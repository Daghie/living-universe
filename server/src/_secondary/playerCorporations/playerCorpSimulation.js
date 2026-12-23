"use strict";

// The background simulation of player corporation members. Each active member
// has one entry in one deadline queue and wakes every 15 to 30 minutes to
// settle that window: its training, its idle work, the income and the corp tax
// on it, and then a look at the next hull. Nothing runs per tick and nothing
// scans the member table after start: a pass pops the members that are due,
// reads their rows by ID, and sleeps until the next deadline.
//
// A member's career decides its idle work: miners mine, combat pilots rat,
// explorers run data and relic sites, industrialists build. dynamicCorp:
// logistics pilots salvage the corp's To Salvage sites (lib/salvage).
//
// A window is settled in stages recorded on the member's simulation row
// before each side effect (an outbox): planned (the trip's allocations, or
// the rolled outcome of a ratting or exploration trip, or the manufacturing
// batch), mined (the work done: the roid transaction keyed by the window, a
// loss recorded with the window's key, or the batch's materials drawn from LU
// stock), priced (gross and tax, or the corp buyback's untaxed price), stocked
// (ore or the product into LU seed stock, keyed; or, for a buyback, the corp's
// payment and then the ore into the corp hangar, each keyed), paid (the
// member's net, keyed) and taxed (the corp's journal
// line, with a command ID per member and window). A restart resumes the stage
// it stopped in with the same keys, so a window is neither repeated nor lost.
//
// The member wallet cap (playerCorpWalletCap, 2026-12-07): a buyback is a corp
// payment, so the pay gate (deps.payGate) is asked once, when the window is
// priced for the buyback, and its answer is saved with the buyback. A member
// at or over its cap (or no longer in the corp) is paid nothing: the ore is
// stocked in the corp hangar unpaid (buyback.kept), no buyback sale is
// recorded, and the window counts as the mining it was. A buyback that pays
// is fenced (deps.durable, the members table's handoff) before its corp
// debit, so a restart can never find it unpriced, ask again and keep ore the
// corp already paid for. A window priced before the gate pays as before.
//
// Catch-up after downtime is capped: a member never settles more than
// MAX_CATCHUP_MS behind, and a pass settles at most MAX_SETTLEMENTS_PER_PASS
// windows before yielding, so a restart spreads the backlog instead of
// stalling.
//
// member schedules (lib/members/memberSchedule). With a schedule
// a member only works while it is online. Nothing is stored for it: the
// window's start is computed from the row's settledThroughMs and the schedule
// (the first moment at or after it that the member is online and not on a
// break), so a restart recomputes the same deadlines. A window ends at its
// natural end or when the session ends, whichever is first (cut pro rata, like
// a hold cut); the member then sits in the queue until the end of its first
// window after the next logon. Offline and break time is never paid and is
// never catch-up backlog. A break does not cut a window already running. Ops
// and trips win: a hold is never ended by a logoff, and when it ends and the
// member is offline by schedule it simply starts no window until it logs on.
// Without a schedule (or with schedules off) none of this applies.
//
// The money-flow switch stops every ISK and stock movement without stopping
// members: windows still pass (they train, travel and show in the roster), but
// they earn nothing, and a window already part way through waits, parked,
// until money flows again.

const WINDOW_MIN_MS = 15 * 60 * 1000;
const WINDOW_SPREAD_MINUTES = 15;
const MAX_CATCHUP_MS = 4 * 60 * 60 * 1000;
const MAX_SETTLEMENTS_PER_PASS = 20;
const PASS_GAP_MS = 250;
const RETRY_MS = 60 * 1000;
const PARK_MS = 5 * 60 * 1000;
const MAX_ORE_OUTBOX = 100;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const TAX_DIVISION = 1000;
const PLAYER_DONATION_ENTRY_TYPE = 10;

const STAGES = Object.freeze(["planned", "mined", "priced", "stocked", "paid", "taxed"]);

const { AVERAGE_RAT_BOUNTY, rollWindow, miningLoss } = require("./playerCorpFieldWork");
const { chooseAgent, maxLevelFor, rollMission } = require("./playerCorpCombatMissions");
const { lpSecurityFactor } = require("../luMissions/combatMissions");
const { tenthsOf } = require("./centers/workArea");
const { rungOfHull } = require("./careers/corpLadders");
const { pace: sharedPace } = require("./pace");

// Idle work by career, and the verb its notes use.
const CAREER_ACTIVITY = Object.freeze({
  miner: "mining",
  combat: "ratting",
  explorer: "exploration",
  industrialist: "manufacturing",
});
const ACTIVITY_VERB = Object.freeze({ mining: "mine", ratting: "rat", exploration: "explore" });
// What the member is paid for, in its wallet and the corp's tax line.
const INCOME_WORDS = Object.freeze({
  mining: "ore sales",
  ratting: "ratting bounties and loot",
  exploration: "exploration loot",
  manufacturing: "manufacturing profit",
});
// Industry skills (SDE type IDs: Industry, Advanced Industry, Mass Production,
// Advanced Mass Production).
const INDUSTRY_SKILL_TYPE_IDS = Object.freeze({
  industry: 3380,
  advancedIndustry: 3388,
  massProduction: 3387,
  advancedMassProduction: 24625,
});
// Refusals from recordLoss that mean the hull is already gone.
const HULL_ALREADY_GONE = new Set(["PLAYER_CORP_MEMBER_PODDED", "PLAYER_CORP_MEMBER_NO_SHIP"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function hash32(text) {
  let hash = 2166136261;
  for (const char of String(text)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

// 15 to 30 whole minutes, fixed by member and window, so a restart computes
// the same deadline and members spread across the clock.
function windowLengthMs(actorNumber, serial) {
  return WINDOW_MIN_MS + (hash32(`${actorNumber}:${serial}`) % (WINDOW_SPREAD_MINUTES + 1)) * 60 * 1000;
}

function windowKey(characterID, serial) {
  return `pcs:${characterID}:${serial}`;
}

function createSimulation(deps = {}) {
  const {
    store,
    members,
    ladders,
    idleMining,
    oreMarket,
    wallets,
    corpWallet,
    treasury,
    getCorporationRecord,
    DeadlineQueue,
    createRandom,
  } = deps;
  for (const [name, value] of Object.entries({
    store, members, ladders, idleMining, oreMarket, wallets, corpWallet, treasury, getCorporationRecord, DeadlineQueue, createRandom,
  })) {
    if (!value) throw new TypeError(`createSimulation requires ${name}`);
  }
  const moneyFlowByConfig = typeof deps.moneyFlowByConfig === "function" ? deps.moneyFlowByConfig : () => true;
  const isUnpayableTaxError = typeof deps.isUnpayableTaxError === "function"
    ? deps.isUnpayableTaxError
    : (errorMsg) => errorMsg === "CORPORATION_NOT_FOUND";
  const systemName = typeof deps.systemName === "function" ? deps.systemName : (id) => String(id);
  // A type's name for the window's ore rows (the member row's "where" line): names only,
  // never part of a decision; without it the row carries typeIDs as before.
  const typeName = typeof deps.typeName === "function" ? deps.typeName : () => null;
  // Ratting and exploration: a hull's class (playerCorpFieldWork) and a
  // system's security. Without them nobody rats or explores.
  const hullClassOf = typeof deps.hullClassOf === "function" ? deps.hullClassOf : () => null;
  const systemSecurity = typeof deps.systemSecurity === "function" ? deps.systemSecurity : () => NaN;
  // playerCorpIdleManufacturing; without it industrialists idle.
  const manufacturing = deps.manufacturing || null;
  // b33 mining in view (playerCorpIdlePresence): what a member mined on grid in
  // its open window. take(characterID, serial) -> { ms, ore, beltID, systemID };
  // windowClosed() after each closed window. Optional; without it nothing
  // changes.
  const onGrid = deps.onGrid || null;
  // Item 87 P1 (lane A2): the corp flight map (createCorpFlights in
  // space/npc/ambientTraffic/corp) and the miner role over it. When they are
  // present and playerCorpFlightsEnabled is on, a working miner's window opens
  // with a real flight: the intent (activity, site, plan) is chosen and saved
  // on row.flight.windowIntent at the window START, the settle at the END reads it
  // and never re-plans, and a 73c kill books on the open window (C3). Without
  // them nothing changes (the virtual window as before).
  // The flight side may arrive as ONE lazy composition (the runtime is built
  // after this engine, so a static object would stay null forever) and/or as
  // individual deps (tests). Every read happens at call time.
  const flightDeps = typeof deps.flightDeps === "function" ? deps.flightDeps : null;
  const compositionNow = () => {
    if (!flightDeps) return null;
    try {
      return flightDeps() || null;
    } catch (_error) {
      return null;
    }
  };
  const flightsRef = () => {
    const composed = compositionNow();
    const own = typeof deps.flights === "function" ? deps.flights() : deps.flights;
    if (own) return own;
    if (!composed) return null;
    return typeof composed.flights === "function" ? composed.flights() : composed.flights || null;
  };
  const flightMinerRef = () => {
    const composed = compositionNow();
    const own = typeof deps.flightMiner === "function" ? deps.flightMiner() : deps.flightMiner;
    if (own) return own;
    if (!composed) return null;
    return typeof composed.miner === "function" ? composed.miner() : composed.miner || null;
  };
  // Item 87 [87-window-start]: lane B's role flights (combat/explorer/
  // logistics) over the same engine. Their window is planned at the window's
  // START like a miner's, the returned intent is saved on row.flight.intent,
  // and the settle at the END books that plan and the flown system. Optional:
  // without the module or its roleOf() role windows keep the settle-time
  // planner (the virtual window as before).
  const flightRolesRef = () => {
    const composed = compositionNow();
    const own = typeof deps.flightRoles === "function" ? deps.flightRoles() : deps.flightRoles;
    if (own) return own;
    if (!composed) return null;
    return typeof composed.roles === "function" ? composed.roles() : composed.roles || null;
  };
  const roleFlightsOf = (member) => {
    const roles = flightRolesRef();
    if (!roles || typeof roles.roleOf !== "function") return null;
    try {
      return roles.roleOf(member) || null;
    } catch (_error) {
      return null;
    }
  };
  const flightsEnabled = typeof deps.flightsEnabled === "function" ? deps.flightsEnabled : () => true;
  const flightOf = typeof deps.flightOf === "function" ? deps.flightOf
    : (characterID) => {
      const flights = flightsRef();
      if (flights && typeof flights.get === "function") return flights.get(characterID);
      const composed = compositionNow();
      return composed && typeof composed.flightOf === "function" ? composed.flightOf(characterID) : null;
    };
  const flightsOn = () => Boolean(flightsRef()) && flightsEnabled() !== false;
  // Item 87 fixC2 (RV-87 59; design section 8a): a member RIDING a wing works
  // the wing's ONE duty site - the lead's frozen window plan (system/belt/site).
  // Null for the lead (its own plan IS the wing's site), a solo member, or a
  // lead plan that names no site. The site itself is reported by the flight
  // composition (it owns the wing rows); without it the member keeps its plan.
  const wingSiteFor = (characterID, member) => {
    const id = toPositiveInt(characterID, 0);
    const mover = id ? flightOf(id) : null;
    if (!mover || !Array.isArray(mover.members) || mover.members.length < 2) return null;
    const leadID = toPositiveInt(mover.leadCharacterID, 0) || toPositiveInt(mover.characterID, 0);
    if (!leadID || leadID === id) return null;
    const composed = compositionNow();
    if (!composed || typeof composed.wingSiteOf !== "function") return null;
    try {
      const site = composed.wingSiteOf(id, { corporationID: toPositiveInt(member && member.corporationID, 0) });
      return site && toPositiveInt(site.systemID, 0) ? site : null;
    } catch (_error) {
      return null;
    }
  };
  // step 3 phase 4: logistics pilots' salvage runs
  // (lib/salvage/salvageWork). Optional.
  const salvageWork = deps.salvageWork || null;
  // Operation centers (step 5): a member works inside its base's area.
  // workAreaOf(member) -> { solarSystemID, radius, floor, ... } | null;
  // areaSystems(area) -> [{ systemID, jumps }] (base system first, then by
  // jumps, shown security at the floor or above). Without them members work
  // around their home system as before.
  const workAreaOf = typeof deps.workAreaOf === "function" ? deps.workAreaOf : null;
  const areaSystems = typeof deps.areaSystems === "function" ? deps.areaSystems : null;
  // The corp danger map (playerCorpDanger, design gap 3): the off-grid miner
  // picks around red and blocked systems instead of rolling dice over them.
  const danger = deps.danger && typeof deps.danger.pickMining === "function" ? deps.danger : null;
  // (hull) -> the mining hull class (mining_frigate, barge, exhumer,
  // industrial_command) for the loss roll; null counts as a plain hull.
  const miningHullClassOf = typeof deps.miningHullClassOf === "function" ? deps.miningHullClassOf : () => null;
  // (member) -> whether the member has no safe base and waits (operation
  // centers, step 4a). A waiting pilot does no field work.
  const waitingForBase = typeof deps.waitingForBase === "function" ? deps.waitingForBase : () => false;
  // step 3 phase 5: explorers hack sites off grid
  // (lib/explore/exploreWork). Optional; without it explorers keep the rolled
  // exploration window.
  const exploreWork = deps.exploreWork || null;
  // (ice and gas mining, step 3): what a miner mines this window.
  // miningChoice.attemptsFor(member) -> [{ family, hull, rung }] best first,
  // or null (then the window mines ore in its active ship, as before);
  // setActiveHull(characterID, hullID) makes the chosen ship its active one.
  // Optional, and guarded: a failure logs once and the window mines as before.
  const miningChoice = deps.miningChoice && typeof deps.miningChoice.attemptsFor === "function" ? deps.miningChoice : null;
  const setActiveHull = typeof deps.setActiveHull === "function" ? deps.setActiveHull : null;
  let miningChoiceWarned = false;
  // playerCorpPrograms; without it nobody sells to a corp buyback.
  const programs = deps.programs || null;
  // Optional: playerCorpWalletCap's pay gate, and () -> { success, durable | pending }
  // (store.handoffWallets: the simulation rows share the members table). See the top.
  const payGate = deps.payGate && typeof deps.payGate.check === "function" ? deps.payGate : null;
  const durable = typeof deps.durable === "function" ? deps.durable : null;
  // Corp combat missions v1 (b34): { enabled(), settingsOf(corporationID) -> { rangeJumps, maxLevel },
  // candidates(systemID, rangeJumps) -> { agents, jumpsBySystem }, payTable() -> { [level]: { isk, baseLP } },
  // isT2(hullTypeID), postLp({ characterID, issuerCorporationID, lp, key }) -> { success },
  // lpTax(corporationID, corporation, lp) -> { tax, net, rate, credit } and postCorpLp({ corporationID, issuerCorporationID, lp, key }).
  // A taxed window's pending record holds lp (the member's net), lpShare, lpTaxRate and lpCorporationID.
  // Without it (or with the switch off) a combat pilot rats.
  const combatMissions = deps.combatMissions && typeof deps.combatMissions.candidates === "function" ? deps.combatMissions : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const setTimer = deps.setTimer || ((fn, ms) => {
    const handle = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpSimulation", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearTimer = deps.clearTimer || ((handle) => clearTimeout(handle));
  // Yields the thread when the slice has run long (pace.js); tests inject one.
  const pace = typeof deps.pace === "function" ? deps.pace : sharedPace;
  const log = deps.log || null;
  // One [CorpActivity] line per working member every ~10 minutes (stats/corpActivity.js).
  const corpActivity = deps.corpActivity || require("./stats/corpActivity").createCorpActivity({ log });
  // member schedules; optional (lib/members/memberSchedule).
  // Without it, or when it is disabled, members work around the clock.
  const schedule = deps.schedule && typeof deps.schedule.stateAt === "function" && typeof deps.schedule.nextChange === "function"
    ? deps.schedule : null;
  const scheduled = () => Boolean(schedule) && (typeof schedule.enabled !== "function" || schedule.enabled() !== false);

  const queue = new DeadlineQueue();
  const inFlight = new Set();
  const retrack = new Set();
  // Hold begins and ends (ops, trips) that arrived while the member's window
  // was settling, in arrival order.
  const deferredHolds = new Map();
  const releaseInProgress = new Set();
  const pendingReleaseReceipts = new Map();
  const cloneValue = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const acceptedReleaseOf = typeof deps.acceptedReleaseOf === "function" ? deps.acceptedReleaseOf : null;
  const acceptedCutsPendingFence = new Map();
  const admissionCutStamps = new Map();
  // characterID -> { key, fence }: the journal mark taken before a window's LP split was written.
  const lpSplitMarks = new Map();
  const acceptedOpOf = typeof deps.acceptedOpOf === "function" ? deps.acceptedOpOf : null;
  let timer = null;
  let timerDueAtMs = Infinity;
  let pumping = null;
  let stopped = false;
  const stats = { passes: 0, settledWindows: 0, pops: 0, parked: 0, skippedMs: 0, offlineSkips: 0 };

  // ---- the money-flow switch ----

  function moneyFlow() {
    const settings = store.getSimulationSettings() || {};
    if (settings.moneyFlow === true || settings.moneyFlow === false) {
      return { enabled: settings.moneyFlow, source: "override" };
    }
    return { enabled: moneyFlowByConfig() !== false, source: "config" };
  }

  function moneyFlowEnabled() {
    return moneyFlow().enabled;
  }

  // on: true, false, or null to follow the config again.
  function setMoneyFlow(on, byCharacterID = 0) {
    const settings = store.getSimulationSettings() || {};
    const next = { ...settings, moneyFlow: on === true || on === false ? on : null, changedAtMs: now(), changedBy: toPositiveInt(byCharacterID, 0) || null };
    const saved = store.saveSimulationSettings(next);
    if (!saved || saved.success !== true) return saved || { success: false, errorMsg: "PLAYER_CORP_SIM_WRITE_FAILED" };
    if (log) log.info(`[PlayerCorpSim] money flow ${on === null ? "follows config" : on ? "on" : "off"} (now ${moneyFlowEnabled() ? "flowing" : "stopped"})`);
    if (moneyFlowEnabled()) kick();
    return { success: true, data: moneyFlow() };
  }

  // A dev knob on idle loss chances (1 = the tables), kept with the switch.
  function riskMultiplier() {
    const raw = (store.getSimulationSettings() || {}).riskMultiplier;
    if (raw === null || raw === undefined) return 1;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : 1;
  }

  // value: a multiplier of 0 or more, or null for the tables again.
  function setRiskMultiplier(value) {
    const numeric = value === null ? null : Number(value);
    if (numeric !== null && !(Number.isFinite(numeric) && numeric >= 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_SIM_RISK_INVALID" };
    }
    const settings = store.getSimulationSettings() || {};
    const saved = store.saveSimulationSettings({ ...settings, riskMultiplier: numeric, changedAtMs: now() });
    if (!saved || saved.success !== true) return saved || { success: false, errorMsg: "PLAYER_CORP_SIM_WRITE_FAILED" };
    return { success: true, data: { riskMultiplier: riskMultiplier() } };
  }

  // ---- rows and the queue ----

  function newRow(member, nowMs) {
    return {
      characterID: toPositiveInt(member.characterID, 0),
      corporationID: toPositiveInt(member.corporationID, 0),
      actorNumber: toPositiveInt(member.actorNumber, 0),
      serial: 1,
      settledThroughMs: nowMs,
      skippedMs: 0,
      pending: null,
      oreOutbox: [],
      lastWindow: null,
      createdAtMs: nowMs,
    };
  }

  // F6/F10 (finding 5): a settle save writes a whole row built before its
  // awaits; the flight writer (corpFlights.saveFlight) and the kill reporter
  // (markHullLost) own their fields. Re-read and carry them, so a flight write
  // or a kill marker that landed during a settle await is never overwritten
  // (the design's one-writer rule; shipFetchTravel's checkpoint precedent).
  function mergeForeignWrites(row, ownFlight = null) {
    const characterID = toPositiveInt(row && row.characterID, 0);
    if (!characterID) return row;
    let latest = null;
    try { latest = store.getSimulation(characterID); } catch (_error) { latest = null; }
    if (!latest) return row;
    const next = { ...row };
    if (ownFlight) next.flight = { ...(latest.flight || {}), ...ownFlight };
    else if (latest.flight) next.flight = latest.flight;
    if (latest.killed && !row.killed) next.killed = latest.killed;
    return next;
  }

  // The settle's own write of a frozen window intent: only windowIntent is
  // this writer's; the flight writer's keys and a kill marker that landed
  // during the planning await are carried.
  function saveSettleIntent(row) {
    const merged = mergeForeignWrites(row, row.flight && row.flight.windowIntent ? { windowIntent: row.flight.windowIntent } : null);
    const saved = saveRow(merged);
    if (!saved.success) throw new Error(saved.errorMsg);
    return merged;
  }

  function saveRow(row) {
    const key = acceptedOpOf && holdOfRow(row)?.kind === "op" ? admissionCutKey(row) : null;
    const stamp = key && admissionCutStamps.get(row.characterID)?.key !== key ? store.captureCareerPersistence?.() : null;
    if (key && admissionCutStamps.get(row.characterID)?.key !== key && stamp?.success !== true) return { success: false, pending: true, errorMsg: "CAREER_CUT_STAMP_UNAVAILABLE" };
    const saved = store.saveSimulation({ ...row, updatedAtMs: now() });
    if (saved?.success === true) { if (stamp) admissionCutStamps.set(row.characterID, { key, fence: stamp }); else if (!key) admissionCutStamps.delete(row.characterID); }
    return saved && saved.success === true ? { success: true } : saved || { success: false, errorMsg: "PLAYER_CORP_SIM_WRITE_FAILED" };
  }

  // A member called to an op, or sent on a work trip, ends its window at the
  // call (pro rata) and then holds, off the queue, until it is released:
  // row.hold = { ref, kind, cutAtMs, endedAtMs? }. Rows saved before holds
  // were general carry row.op = { opID, cutAtMs, endedAtMs? }, read as the
  // hold "op:<opID>".
  const opRef = (opID) => `op:${opID}`;
  const opIDOf = (ref) => String(ref || "").slice("op:".length);

  // The row's held-time counter for a hold of this kind, ms added: opMs for
  // ops, heldMs for trips.
  function addHeldTime(row, kind, ms) {
    // "offline" is time the schedule had the member logged off.
    if (kind === "offline") return { offlineMs: (Number(row.offlineMs) || 0) + ms };
    return kind === "op" ? { opMs: (Number(row.opMs) || 0) + ms } : { heldMs: (Number(row.heldMs) || 0) + ms };
  }

  // the first moment at or after fromMs the member works (online
  // and not on a break); fromMs itself when schedules are off. Always finite.
  function workStartAfter(characterID, fromMs) {
    if (!scheduled()) return fromMs;
    let at = fromMs;
    for (let step = 0; step < 24; step += 1) {
      const state = schedule.stateAt(characterID, at);
      if (state.online && !state.onBreak) return at;
      const next = schedule.nextChange(characterID, at);
      if (next === null || next === undefined || !(next > at)) break;
      at = next;
    }
    // Nothing found within reach: look again a day later rather than never.
    return Math.max(at, fromMs) + 24 * 60 * 60 * 1000;
  }

  // when the session the member is in at atMs ends (Infinity
  // without a schedule).
  function sessionEndAt(characterID, atMs) {
    if (!scheduled()) return Infinity;
    const end = Number(schedule.stateAt(characterID, atMs).sessionEndsAtMs);
    return Number.isFinite(end) && end > atMs ? end : Infinity;
  }

  // where the row's next window starts.
  function windowStartOf(row) {
    return scheduled() ? workStartAfter(row.characterID, Number(row.settledThroughMs)) : Number(row.settledThroughMs);
  }

  // a window starting at startMs ends at its natural length or
  // when the session ends.
  function windowEndFrom(row, startMs) {
    return Math.min(startMs + windowLengthMs(row.actorNumber, row.serial), sessionEndAt(row.characterID, startMs));
  }

  // ---- item 87: the window intent (saved at the window's START, lane A2) ----
  // row.flight.windowIntent = { serial, key, takenAtMs, windowStartMs,
  // windowEndMs, planned } with planned the planner output ({ activity, site,
  // systemID, allocations, ... }) or null for a window with no work. The
  // field is the SIMULATION's (the foundation's flight.intent is the role
  // intent and is rewritten by saveFlight); the window it names is part of the
  // value, so a stale one (an older serial, a cut window) is never consumed.
  function intentOf(row) {
    const intent = row && row.flight && row.flight.windowIntent;
    if (!intent) return null;
    if (Number(intent.serial) !== Number(row.serial)) return null;
    if (String(intent.key || "") !== windowKey(row.characterID, row.serial)) return null;
    return intent;
  }

  function withIntent(row, planned, windowStartMs, windowEndMs, nowMs) {
    return {
      ...row,
      flight: {
        ...(row.flight || {}),
        windowIntent: {
          serial: row.serial,
          key: windowKey(row.characterID, row.serial),
          takenAtMs: nowMs,
          windowStartMs,
          windowEndMs,
          planned: planned ? cloneValue(planned) : null,
        },
      },
    };
  }

  // The intent a settle may consume: the same window (start and end agree; a
  // hold cut or a schedule change re-plans for the window it actually ran).
  function intentForWindow(row, windowStartMs, windowEndMs) {
    const intent = intentOf(row);
    if (!intent) return null;
    if (Number(intent.windowStartMs) !== Number(windowStartMs) || Number(intent.windowEndMs) !== Number(windowEndMs)) return null;
    return intent;
  }

  // Item 87 [87-window-start]: the role flight intent lane B returned at the
  // window's START and the window-start pass saved on row.flight.intent
  // ({ activity, systemID, anchorID, position, hullTypeID, serial, ownerID,
  // windowStartMs, windowEndMs }). The settle books ITS system: the flight is
  // where the window's work was, whatever the settle-time planner would pick.
  // The window it names is part of the value, so a stale intent is never read.
  function roleIntentForWindow(row, windowStartMs, windowEndMs) {
    const intent = row && row.flight && row.flight.intent;
    if (!intent) return null;
    if (!toPositiveInt(intent.systemID, 0)) return null;
    if (Number(intent.serial) && Number(intent.serial) !== Number(row.serial)) return null;
    if (Number(intent.windowStartMs) !== Number(windowStartMs) || Number(intent.windowEndMs) !== Number(windowEndMs)) return null;
    return intent;
  }

  // The window-start pass saves the returned intent on row.flight (the
  // foundation's field, merged through a re-read so the flight writer's own
  // keys survive; F6: one writer, re-read + merge).
  function saveRoleFlightIntent(characterID, intent) {
    if (!intent) return;
    const current = store.getSimulation(characterID);
    if (!current) return;
    const saved = saveRow({ ...current, flight: { ...(current.flight || {}), intent: cloneValue(intent) } });
    if (!saved.success) throw new Error(saved.errorMsg);
  }

  // C3: the kill that happened on the OPEN window, named by the flight's
  // members[].killed (tripKey pcs:<char>:<serial>, written by onHullLost).
  // A kill on a later window never makes an earlier one lost. The serial comes
  // from killed.serial when present, else from the tripKey's own serial (the
  // wing loss mirror writes `{ atMs, tripKey }` and no serial, finding 3).
  function flightKillOf(characterID, serial) {
    if (!flightsOn() || !flightOf) return null;
    const mover = flightOf(characterID);
    const members = mover && Array.isArray(mover.members) ? mover.members : [];
    const entry = members.find((member) => Number(member && member.characterID) === Number(characterID)) || members[0] || null;
    const killed = entry && entry.killed;
    if (!killed) return null;
    const match = /^pcs:(\d+):(\d+)$/.exec(String(killed.tripKey || ""));
    if (match && Number(match[1]) !== Number(characterID)) return null;
    const killedSerial = toPositiveInt(killed.serial, 0) || (match ? Number(match[2]) : 0);
    if (killedSerial !== Number(serial)) return null;
    return killed;
  }

  // C3 (finding 3): apply a window's kill to the plan the settle is about to
  // book: lost once under the window key, no loot, bounty only for the share
  // worked before the kill (killedWindow's rule). A plan whose own roll
  // already lost keeps that roll's numbers (one loss, replay-safe), and a
  // mission/LP share the window did not finish is dropped.
  function withWindowKill(planned, killed, windowStartMs, windowEndMs) {
    const share = killShare(windowStartMs, windowEndMs, killed.atMs);
    const prior = planned.outcome || {};
    const wasLost = prior.lost === true;
    const bounty = wasLost ? Number(prior.bounty) || 0 : roundIsk((Number(prior.bounty) || 0) * share);
    const next = { ...planned };
    if (planned.mission) {
      delete next.mission;
      next.lp = 0;
      delete next.lpShare;
      next.missionsDone = 0;
    }
    next.outcome = {
      ...prior,
      lost: true,
      killed: true,
      workedShare: wasLost ? prior.workedShare : Math.round(share * 1000) / 1000,
      bounty,
      loot: 0,
      gross: bounty,
      ...(killed.tripKey ? { tripKey: killed.tripKey } : {}),
    };
    // finish() clears the marker only for the window it consumed.
    next.killConsumed = true;
    return next;
  }

  // the time from the row's settledThroughMs to cutAtMs holds no
  // working time (the member was offline or on a break until the hold took
  // it): close it, so a hold's end never waits for a window that cannot run.
  function closeIdleGap(row) {
    if (!scheduled() || !row || row.pending) return row;
    const hold = holdOfRow(row);
    if (!hold) return row;
    const cutAtMs = Number(hold.cutAtMs) || 0;
    const settled = Number(row.settledThroughMs);
    if (settled >= cutAtMs || windowStartOf(row) < cutAtMs) return row;
    return { ...row, ...addHeldTime(row, "offline", cutAtMs - settled), settledThroughMs: cutAtMs };
  }

  // A work trip's cut window settles this long after the cut, and a trip
  // released before then is undone: the window keeps its natural end, so a
  // trip whose start failed at once does not chop it. Ops settle at the cut
  // and are never undone.
  const UNDO_HOLD_MS = 60 * 1000;

  // Playtest-2 F: the old emergency draft wrote "op:<opID>:<char>" / op_emergency
  // over the op's own hold. Rows saved like that (live, or ended by a boot
  // sync) read as the op's own hold ("op:<opID>", kind op, same cut), so
  // admission, release and endHold treat them as the op's and end them with it.
  function holdOfRow(row) {
    if (!row) return null;
    if (row.hold && row.hold.ref) {
      const legacy = row.hold.kind === "op_emergency" && /^(op:[^:]+):\d+$/.exec(String(row.hold.ref));
      return legacy ? { ...row.hold, ref: legacy[1], kind: "op" } : row.hold;
    }
    if (row.op && row.op.opID !== undefined && row.op.opID !== null) {
      return {
        ref: opRef(row.op.opID),
        kind: "op",
        cutAtMs: Number(row.op.cutAtMs) || 0,
        ...(Number(row.op.endedAtMs) > 0 ? { endedAtMs: Number(row.op.endedAtMs) } : {}),
      };
    }
    return null;
  }

  // The row with its hold set (null clears it); an old row.op goes.
  function withHold(row, hold) {
    const { op: _op, ...rest } = row;
    return { ...rest, hold: hold || null };
  }

  // A hold that has ended, with no idle time before its cut left to settle: no window's
  // finish() will release it (the backlog trim, or a changed schedule, moved the window's
  // start past the cut). The member would stand still for ever. A hold with no endedAtMs
  // still belongs to its owner (an op, a trip, a kit trip) and is never released here.
  function endedAndIdle(row) {
    const hold = holdOfRow(row);
    return Boolean(hold && !row.pending && Number(hold.endedAtMs) > 0 && windowStartOf(row) >= (Number(hold.cutAtMs) || 0));
  }

  // That hold released: idle windows resume at fromMs, or where the row stands when that is later.
  function releaseEnded(row, fromMs) {
    const settled = Number(row.settledThroughMs);
    const next = Math.max(settled, fromMs);
    return { ...withHold(row, null), ...addHeldTime(row, holdOfRow(row).kind, next - settled), settledThroughMs: next };
  }

  function dueAtOf(row) {
    if (row.pending) return Number(row.pending.windowEndMs) || 0;
    // Due at once: settleDue releases it.
    if (endedAndIdle(row)) return Number(holdOfRow(row).endedAtMs);
    // the window starts when the member works, and ends with its
    // session; the schedule is walked once.
    const startMs = windowStartOf(row);
    const naturalEndMs = windowEndFrom(row, startMs);
    const hold = holdOfRow(row);
    if (hold) {
      const cutAtMs = Number(hold.cutAtMs) || 0;
      if (startMs >= cutAtMs) return Infinity;
      const endMs = Math.min(naturalEndMs, cutAtMs);
      return endMs === cutAtMs && hold.kind !== "op" && !hold.endedAtMs ? cutAtMs + UNDO_HOLD_MS : endMs;
    }
    // Item 87: with flights on, a window OPENS with its intent (and the
    // member's flight). Until the intent is saved the queue wakes at the
    // window's start; afterwards at its end.
    if (flightsOn() && !intentOf(row)) return startMs;
    return naturalEndMs;
  }

  // A member held on a ship pickup trip (kind "kit") still reviews its ships
  // once a window length: the review takes the kit at the hub, retries one that
  // failed for a passing reason, and gives the trip up after the hub wait
  // limit, which releases the hold. Without it the member would stay held.
  function heldOnKitTrip(row) {
    const hold = holdOfRow(row);
    return Boolean(row && !row.pending && hold && hold.kind === "kit" && !hold.endedAtMs &&
      windowStartOf(row) >= (Number(hold.cutAtMs) || 0));
  }

  // When the member is next due on the queue: its window's due time, or for a
  // member held on a kit trip its next ship review (never before nowMs).
  function queueAtOf(row, nowMs = now()) {
    if (!heldOnKitTrip(row)) return dueAtOf(row);
    return Math.max(Number(row.settledThroughMs), nowMs) + windowLengthMs(row.actorNumber, row.serial);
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
    const delay = Math.max(0, Math.min(MAX_TIMER_DELAY_MS, dueAtMs - now()));
    timer = setTimer(() => {
      timer = null;
      timerDueAtMs = Infinity;
      kick();
    }, delay);
  }

  function scheduleAt(characterID, dueAtMs) {
    if (!Number.isFinite(dueAtMs)) {
      queue.remove(String(characterID));
      return;
    }
    queue.schedule(String(characterID), dueAtMs, null);
  }

  // Puts a member on the queue at its next deadline, creating its row the
  // first time. A member who just joined starts its first window now.
  function track(characterID, nowMs = now()) {
    const id = toPositiveInt(characterID, 0);
    if (!id || stopped) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    if (inFlight.has(id)) {
      retrack.add(id);
      return { success: true, data: { deferred: true } };
    }
    const member = store.getMember(id);
    if (!member || member.state !== "active") {
      queue.remove(String(id));
      armTimer();
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    }
    const admissionPoint = acceptedOpOf ? readAdmissionSimulation(id) : null;
    if (admissionPoint && (!admissionPoint.success || admissionPoint.isCurrent?.() !== true || !admissionPoint.found && !admissionMayCreate(member))) { scheduleAt(id, nowMs + RETRY_MS); armTimer(); return { success: false, pending: true, errorMsg: admissionPoint.errorMsg || "CAREER_FRONTIER_UNPROVEN" }; }
    let row = admissionPoint ? admissionPoint.data : store.getSimulation(id);
    if (!row) {
      row = newRow(member, nowMs);
      const saved = saveRow(row);
      if (!saved.success) return saved;
    }
    scheduleAt(id, queueAtOf(row));
    armTimer();
    return { success: true, data: { dueAtMs: dueAtOf(row) } };
  }

  // The pending window of a dismissed member whose paid buyback never reached the hangar, or null.
  function owedBuybackOf(characterID) {
    const row = store.getSimulation(characterID);
    const pending = row && row.pending;
    const buyback = pending && pending.stage === "priced" ? pending.buyback : null;
    return buyback && buyback.paid && !buyback.kept && !buyback.stocked ? { row, pending } : null;
  }

  // The corp's payment goes back (the ore never existed in a hangar: no member is paid for it). The refund is keyed
  // by the window, so a retry never pays twice. The stock step runs first (unforced): an ambiguous drop retries under its
  // key (it may have landed), a landed drop closes as stocked (no refund), only a definite refusal refunds. Returns "none", "refunded" or "retry".
  async function refundDepartedBuyback(characterID, member) {
    const owed = owedBuybackOf(characterID);
    if (!owed) return "none";
    if (!moneyFlowEnabled()) return "retry";
    const step = await settleBuyback(owed.pending, member, (pending) => {
      const saved = saveRow({ ...owed.row, pending });
      if (!saved.success) throw new Error(saved.errorMsg);
      return pending;
    });
    if (step === "retry") return "retry";
    if (log) log.warn(`[PlayerCorpSim] ${owed.pending.key} member ${characterID} left with a paid buyback not stocked; the corp's payment was refunded`);
    return "refunded";
  }

  function untrack(characterID) {
    acceptedCutsPendingFence.delete(toPositiveInt(characterID, 0));
    // A paid buyback still waiting to stock stays queued (due now): settleDue refunds it for the departed member.
    if (owedBuybackOf(toPositiveInt(characterID, 0))) { scheduleAt(toPositiveInt(characterID, 0), now()); armTimer(); return; }
    const admissionID = toPositiveInt(characterID, 0);
    if (admissionCutStamps.get(admissionID)?.fence.isDurable() === true) admissionCutStamps.delete(admissionID);
    queue.remove(String(toPositiveInt(characterID, 0)));
    armTimer();
  }

  // ---- holds: ops and work trips ----

  // A member called to an op or sent on a work trip: its current window ends
  // at atMs and settles early, pro rata (the work is planned over the
  // shortened window), and no new window starts until endHold. A window
  // already settling (its end is past) finishes as it was. Idempotent per
  // ref. A hold begun while another is still on the row takes its place from
  // the first one's cut, so the time between is never paid as idle time.
  function beginHold(characterID, ref, atMs = now(), kind = null, acceptedCut = null) {
    const id = toPositiveInt(characterID, 0);
    if (!id) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    const holdRef = String(ref || "");
    if (!holdRef) return { success: false, errorMsg: "PLAYER_CORP_HOLD_INVALID" };
    if (inFlight.has(id)) {
      defer(id, { kind: "begin", ref: holdRef, holdKind: kind, atMs });
      return { success: true, data: { deferred: true } };
    }
    const member = store.getMember(id);
    if (!member || member.state !== "active") return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    // b33: an idle hull of this member comes off grid before the hold's own
    // squad (op) or trip can fly it.
    if (onGrid) onGrid.memberHeld(id);
    const admissionPoint = acceptedOpOf && holdRef.startsWith("op:") ? readAdmissionSimulation(id) : null;
    if (admissionPoint && (!admissionPoint.success || !admissionPoint.found || admissionPoint.isCurrent?.() !== true)) return { success: false, pending: true, errorMsg: admissionPoint.errorMsg || "EXISTING_CAREER_ROW_UNPROVEN" };
    const row = admissionPoint ? admissionPoint.data : store.getSimulation(id) || newRow(member, atMs);
    const current = holdOfRow(row);
    if (current && current.ref === holdRef && !current.endedAtMs) return { success: true, data: { cutAtMs: current.cutAtMs } };
    const cutAtMs = current
      ? Number(current.cutAtMs) || 0
      : Math.max(Number(atMs) || 0, row.pending ? Number(row.pending.windowEndMs) || 0 : 0);
    const holdKind = kind ? String(kind) : holdRef.startsWith("op:") ? "op" : null;
    const next = closeIdleGap(withHold(row, { ref: holdRef, ...(holdKind ? { kind: holdKind } : {}), cutAtMs }));
    if (acceptedCut && (JSON.stringify(row) !== JSON.stringify(acceptedCut.row) || acceptedCut.isCurrent() !== true)) return { success: false, pending: true, errorMsg: "OP_RELEASE_RECONSTRUCT_CHANGED" };
    const saved = acceptedCut ? store.saveSimulation({ ...next, updatedAtMs: acceptedCut.updatedAtMs }) : saveRow(next);
    if (!saved.success) return saved;
    scheduleAt(id, queueAtOf(next));
    armTimer();
    if (queue.peek() && queue.peek().dueAtMs <= now()) kick();
    return { success: true, data: { cutAtMs } };
  }

  // The hold released the member at atMs: idle windows resume from then, so
  // held time is never paid twice as idle time. Only the hold's own ref (or
  // no ref) ends it.
  function endHold(characterID, ref, atMs = now(), acceptedRelease = null) {
    const id = toPositiveInt(characterID, 0);
    if (!id) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" };
    if (inFlight.has(id)) {
      defer(id, { kind: "end", ref: ref ? String(ref) : null, atMs });
      return { success: true, data: { deferred: true } };
    }
    const stored = store.getSimulation(id);
    const hold = holdOfRow(stored);
    if (!hold || (ref && hold.ref !== String(ref))) return { success: true, data: { held: false } };
    const row = closeIdleGap(stored);
    const cutAtMs = Number(hold.cutAtMs) || 0;
    const endedAtMs = Math.max(Number(atMs) || 0, cutAtMs);
    const settledBeforeCut = Number(row.settledThroughMs) < cutAtMs;
    let next;
    if (hold.kind !== "op" && !row.pending && settledBeforeCut && !hold.endedAtMs && endedAtMs - cutAtMs < UNDO_HOLD_MS) {
      // Over before its cut window settled: the window keeps its natural end.
      next = withHold(row, null);
    } else if (row.pending || settledBeforeCut) {
      // The cut window has not closed yet: finish() resumes from endedAtMs.
      next = withHold(row, { ...hold, endedAtMs });
    } else {
      const heldMs = Math.max(0, endedAtMs - Number(row.settledThroughMs));
      next = {
        ...withHold(row, null),
        ...addHeldTime(row, hold.kind, heldMs),
        settledThroughMs: Math.max(Number(row.settledThroughMs), endedAtMs),
      };
    }
    const receiptFence = acceptedRelease ? store.captureCareerPersistence?.() : null;
    if (acceptedRelease && receiptFence?.success !== true) return { success: false, pending: true, errorMsg: "OP_RELEASE_ACK_UNSUPPORTED" };
    if (acceptedRelease) {
      if (acceptedRelease.isCurrent() !== true) return { success: false, pending: true, errorMsg: "OP_RELEASE_CHANGED" };
      next = { ...next, lastOpRelease: { ...cloneValue(acceptedRelease.data), cutAtMs, endedAtMs } };
    }
    const saved = acceptedRelease ? store.saveSimulation({ ...next, updatedAtMs: acceptedRelease.updatedAtMs }) : saveRow(next);
    if (!saved.success) return saved;
    if (acceptedRelease) pendingReleaseReceipts.set(id, { fingerprint: JSON.stringify(next.lastOpRelease), fence: receiptFence });
    const member = store.getMember(id);
    if (member && member.state === "active") {
      scheduleAt(id, queueAtOf(next));
      armTimer();
    }
    return { success: true, data: { held: false } };
  }

  // Ops keep their own calls: the hold "op:<opID>".
  function beginOp(characterID, opID, atMs = now()) {
    return beginHold(characterID, opRef(opID), atMs, "op");
  }

  // With no opID, whatever op holds the member; never a trip.
  function endOp(characterID, opID, atMs = now()) {
    if (opID) return endHold(characterID, opRef(opID), atMs);
    const hold = holdOfRow(store.getSimulation(toPositiveInt(characterID, 0)));
    return hold && hold.kind === "op" ? endHold(characterID, hold.ref, atMs) : { success: true, data: { held: false } };
  }

  function defer(characterID, entry) {
    if (entry.kind === "accepted-op-end" && deferredHolds.get(characterID)?.some(old => old.kind === entry.kind && old.opID === entry.opID && old.atMs === entry.atMs)) return;
    if (!deferredHolds.has(characterID)) deferredHolds.set(characterID, []);
    deferredHolds.get(characterID).push(entry);
  }

  function applyDeferredHolds(characterID) {
    const deferred = deferredHolds.get(characterID);
    if (!deferred) return;
    deferredHolds.delete(characterID);
    for (const entry of deferred) {
      if (entry.kind === "begin") beginHold(characterID, entry.ref, entry.atMs, entry.holdKind);
      else if (entry.kind === "accepted-op-end") finishAcceptedOpHold(characterID, entry.opID, entry.atMs);
      else endHold(characterID, entry.ref, entry.atMs);
    }
  }


  function validOpRelease(marker, home) {
    if (!marker || !home || marker.schema !== 1) return false;
    for (const key of ["corporationID", "characterID", "opID", "joinedAtMs", "hullID", "homeAtMs", "careerResumeAtMs", "releasedAtMs"]) if (marker[key] !== home[key]) return false;
    return Number.isSafeInteger(marker.cutAtMs) && marker.cutAtMs >= home.joinedAtMs &&
      marker.endedAtMs === Math.max(home.releasedAtMs, marker.cutAtMs);
  }
  function releaseHome(member, opID, atMs) {
    if (!acceptedReleaseOf) return { success: false, pending: true, errorMsg: "ACCEPTED_HOME_READER_UNSUPPORTED" };
    let answer;
    try { answer = acceptedReleaseOf(member, opID); } catch (error) { return { success: false, pending: true, errorMsg: error.message }; }
    if (!answer?.success || answer.state !== "home" || answer.data?.opID !== opID || answer.data.characterID !== member.characterID ||
        answer.data.corporationID !== member.corporationID || atMs != null && answer.data.releasedAtMs !== atMs || answer.isCurrent?.() !== true) {
      return { success: false, pending: true, state: answer?.state, errorMsg: answer?.errorMsg || "ACCEPTED_HOME_PENDING" };
    }
    return answer;
  }
  function readOpReleaseAcknowledgement(characterID, opID, atMs) {
    const member = store.getMember(characterID), home = member && releaseHome(member, opID, atMs);
    if (!home?.success || typeof store.readCareerSimulationPoint !== "function") return home || { success: false, pending: true };
    const current = store.readCareerSimulationPoint(characterID), sql = store.readCareerSimulationPoint(characterID, { persisted: true });
    const marker = current.data?.lastOpRelease;
    if (!current.success || !sql.success || !current.found || !sql.found || current.data.corporationID !== home.data.corporationID ||
        sql.data.corporationID !== home.data.corporationID || !validOpRelease(marker, home.data) ||
        JSON.stringify(marker) !== JSON.stringify(sql.data?.lastOpRelease) || current.isCurrent?.() !== true || sql.isCurrent?.() !== true || home.isCurrent() !== true) {
      return { success: false, pending: true, errorMsg: "OP_RELEASE_SQL_PENDING" };
    }
    const captured = pendingReleaseReceipts.get(characterID);
    if (captured && (captured.fingerprint !== JSON.stringify(marker) || captured.fence.isDurable() !== true)) {
      return { success: false, pending: true, errorMsg: "OP_RELEASE_OWN_ACK_PENDING" };
    }
    if (captured) {
      pendingReleaseReceipts.delete(characterID);
      // The last squad may have stopped polling while this miner was held.
      if (onGrid && !holdOfRow(current.data) && current.data.lastWindow?.activity === "mining") {
        onGrid.windowClosed(characterID);
      }
    }
    return { success: true, durable: true, data: cloneValue(marker) };
  }

  function recoverMissingAcceptedCut(member, point, home, updatedAtMs) {
    const pending = errorMsg => ({ success: false, pending: true, errorMsg });
    if (home.origin !== "owned-op" || home.admissionCutAtMs != null) return pending("OP_RELEASE_CERTIFIED_CUT_MISSING");
    const sql = store.readCareerSimulationPoint(member.characterID, { persisted: true });
    const row = point.data, joinedAtMs = home.data.joinedAtMs;
    if (!sql.success || !sql.found || JSON.stringify(row) !== JSON.stringify(sql.data) ||
        !Number.isSafeInteger(row.serial) || row.serial < 1 || row.characterID !== member.characterID ||
        row.corporationID !== member.corporationID || row.actorNumber !== member.actorNumber ||
        !Number.isSafeInteger(row.createdAtMs) || row.createdAtMs > joinedAtMs ||
        !Number.isSafeInteger(row.settledThroughMs) || holdOfRow(row)) return pending("OP_RELEASE_MISSING_CUT_FRONTIER_UNPROVEN");
    if (row.pending && (row.pending.characterID !== member.characterID || row.pending.serial !== row.serial ||
        row.pending.key !== 'pcs:' + member.characterID + ':' + row.serial ||
        !Number.isSafeInteger(row.pending.windowStartMs) || !Number.isSafeInteger(row.pending.windowEndMs) ||
        row.pending.windowStartMs > row.pending.windowEndMs)) return pending("OP_RELEASE_POST_CUT_RECIPE");
    if (row.lastWindow && !Number.isSafeInteger(row.lastWindow.windowEndMs)) return pending("OP_RELEASE_POST_CUT_HISTORY");
    if (row.lastOpRelease && !Number.isSafeInteger(row.lastOpRelease.endedAtMs)) return pending("OP_RELEASE_NEWER_RECEIPT");
    // The member's own career went on past the call (the op was cancelled before
    // admission cut it, so no hold was ever written): it was never held, so
    // there is no held time to settle. Only the release receipt is written -
    // no hold, no held time, no pay - and the op may close.
    const movedOn = row.settledThroughMs > joinedAtMs || (row.lastWindow && row.lastWindow.windowEndMs > joinedAtMs) ||
      (row.lastOpRelease && row.lastOpRelease.endedAtMs > joinedAtMs) || (row.pending && row.pending.windowEndMs > joinedAtMs);
    if (movedOn) {
      const fence = store.captureCareerPersistence?.();
      if (fence?.success !== true) return pending("OP_RELEASE_ACK_UNSUPPORTED");
      if (!(point.isCurrent?.() === true && sql.isCurrent?.() === true && home.isCurrent?.() === true)) return pending("OP_RELEASE_MISSING_CUT_CHANGED");
      const marker = { ...cloneValue(home.data), cutAtMs: joinedAtMs, endedAtMs: Math.max(home.data.releasedAtMs, joinedAtMs) };
      const saved = store.saveSimulation({ ...row, lastOpRelease: marker, updatedAtMs });
      if (!saved.success) return saved;
      pendingReleaseReceipts.set(member.characterID, { fingerprint: JSON.stringify(marker), fence });
      return { success: true, data: { neverHeld: true } };
    }
    const authority = { row, updatedAtMs, isCurrent: () => point.isCurrent?.() === true && sql.isCurrent?.() === true && home.isCurrent?.() === true };
    if (!authority.isCurrent()) return pending("OP_RELEASE_MISSING_CUT_CHANGED");
    return beginHold(member.characterID, opRef(home.data.opID), joinedAtMs, "op", authority);
  }

  function finishAcceptedOpHold(characterID, opID, atMs) {
    const id = toPositiveInt(characterID, 0);
    const pending = errorMsg => { scheduleAt(id, now() + RETRY_MS); armTimer(); return { success: false, pending: true, errorMsg }; };
    if (inFlight.has(id)) {
      defer(id, { kind: "accepted-op-end", opID, atMs });
      return { success: false, pending: true, deferred: true };
    }
    if (releaseInProgress.has(id)) return { success: false, pending: true, errorMsg: "OP_RELEASE_REENTRANT" };
    releaseInProgress.add(id);
    try {
      const updatedAtMs = now(), member = store.getMember(id);
      if (!member || typeof store.readCareerSimulationPoint !== "function") return pending("OP_RELEASE_STORE_UNSUPPORTED");
      let point = store.readCareerSimulationPoint(id);
      const home = releaseHome(member, opID, atMs);
      if (!point.success || !point.found || !home.success || point.data.corporationID !== member.corporationID) return pending(home.errorMsg || "OP_RELEASE_POINT_UNPROVEN");
      let held = holdOfRow(point.data);
      if (!validOpRelease(point.data.lastOpRelease, home.data) && held && (held.kind !== "op" || held.ref !== opRef(opID))) return pending("OP_RELEASE_DIFFERENT_HOLD");
      if (!validOpRelease(point.data.lastOpRelease, home.data)) {
        if (!held) {
          const recovered = recoverMissingAcceptedCut(member, point, home, updatedAtMs);
          if (recovered?.success !== true || recovered.data?.deferred) return pending(recovered?.errorMsg || "OP_RELEASE_CUT_RECOVERY_PENDING");
          point = store.readCareerSimulationPoint(id); held = point.success && holdOfRow(point.data);
          // The cut write invalidates the prior owner stamp; get fresh positive HOME.
          return pending("OP_RELEASE_CUT_RECOVERED_RETRY_END");
        }
        if (!Number.isSafeInteger(held.cutAtMs) || held.cutAtMs < home.data.joinedAtMs) return pending("OP_RELEASE_NO_MATCHING_HOLD");
        const authority = { data: home.data, updatedAtMs,
          isCurrent: () => point.isCurrent?.() === true && home.isCurrent?.() === true };
        const ended = endHold(id, opRef(opID), home.data.releasedAtMs, authority);
        if (ended?.success !== true || ended.data?.deferred) return pending(ended?.errorMsg || "OP_RELEASE_DEFERRED");
      }
      // Ops owns one queued handoff after its bounded release batch.
      const proof = readOpReleaseAcknowledgement(id, opID, atMs);
      return proof.success ? proof : pending(proof.errorMsg);
    } finally { releaseInProgress.delete(id); }
  }
  function recoverAcceptedHome(row, member) {
    const awaiting = pendingReleaseReceipts.get(member.characterID);
    if (awaiting && awaiting.fence.isDurable() !== true) return { row, retryAtMs: now() + RETRY_MS };
    const held = holdOfRow(row);
    if (!acceptedReleaseOf || held?.kind !== "op" || held.endedAtMs) return { row };
    const home = releaseHome(member, opIDOf(held.ref));
    if (home.state === "not-home") return { row };
    if (!home.success) return { row, retryAtMs: now() + RETRY_MS };
    const ended = finishAcceptedOpHold(member.characterID, home.data.opID, home.data.releasedAtMs);
    return ended.success ? { row: store.getSimulation(member.characterID) || row } : { row, retryAtMs: now() + RETRY_MS };
  }

  // ---- the pass ----

  function kick() {
    if (stopped) return Promise.resolve();
    if (pumping) return pumping;
    pumping = runPass().finally(() => {
      pumping = null;
      if (stopped) return;
      const head = queue.peek();
      if (head && head.dueAtMs <= now()) {
        // More is due than one pass settles: yield, then carry on.
        if (timer) clearTimer(timer);
        timerDueAtMs = now() + PASS_GAP_MS;
        timer = setTimer(() => {
          timer = null;
          timerDueAtMs = Infinity;
          kick();
        }, PASS_GAP_MS);
      } else {
        armTimer();
      }
    });
    return pumping;
  }

  // One pass at a time: kick() hands a second caller the running pass. The
  // pass yields the thread between members (pace) so a long catch-up does not
  // hold the server; each member's turn reads its row and the clock afresh
  // after the yield, and a member a hold or op reached meanwhile is settled
  // as it now is.
  async function runPass() {
    stats.passes += 1;
    let settled = 0;
    // Every pop counts against the pass, parked and early ones too.
    for (let popped = 0; popped < MAX_SETTLEMENTS_PER_PASS && !stopped; popped += 1) {
      await pace();
      if (stopped) break;
      const nowMs = now();
      const entry = queue.popDue(nowMs);
      if (!entry) break;
      stats.pops += 1;
      const characterID = toPositiveInt(entry.key, 0);
      inFlight.add(characterID);
      try {
        const outcome = await settleDue(characterID, nowMs);
        if (outcome === "settled") settled += 1;
      } catch (error) {
        if (log) log.warn(`[PlayerCorpSim] window for ${characterID} failed: ${error.message}`);
        scheduleAt(characterID, now() + RETRY_MS);
      } finally {
        inFlight.delete(characterID);
        if (retrack.delete(characterID)) track(characterID);
        applyDeferredHolds(characterID);
      }
    }
    flushActivity();
    return settled;
  }



  function admissionCutKey(row) {
    return JSON.stringify({ characterID: row?.characterID, corporationID: row?.corporationID,
      serial: row?.serial, hold: holdOfRow(row), settledThroughMs: row?.settledThroughMs, pending: row?.pending || null });
  }
  function readAdmissionSimulation(id) {
    try { return store.readCareerSimulationPoint?.(id) || { success: false, errorMsg: "CAREER_POINT_UNSUPPORTED" }; }
    catch (error) { return { success: false, errorMsg: error.message }; }
  }
  function admissionMayCreate(member) {
    if (!acceptedOpOf) return true;
    try { const owner = acceptedOpOf(member); return !owner || owner.state === "claim_only"; }
    catch (_) { return false; }
  }
  function proveAdmissionCut(row, accepted) {
    if (typeof store.readCareerSimulationPoint !== "function") return false;
    const current = readAdmissionSimulation(row.characterID);
    let sql; try { sql = store.readCareerSimulationPoint(row.characterID, { persisted: true }); } catch (_) { return false; }
    const project = value => ({ characterID: value?.characterID, corporationID: value?.corporationID, hold: holdOfRow(value),
      settledThroughMs: value?.settledThroughMs, pending: value?.pending || null });
    const expected = JSON.stringify(project(row)), hold = holdOfRow(row);
    const proven = current.success && current.found && sql.success && sql.found &&
      hold?.ref === opRef(accepted.opID) && hold.kind === "op" && hold.cutAtMs === accepted.joinedAtMs && !hold.endedAtMs &&
      expected === JSON.stringify(project(current.data)) && expected === JSON.stringify(project(sql.data)) &&
      current.isCurrent?.() === true && sql.isCurrent?.() === true;
    if (!proven) { try { store.promptCareerPersistence?.(); } catch (_) {} }
    const stamp = admissionCutStamps.get(row.characterID);
    return Boolean(proven && (!stamp || stamp.key === admissionCutKey(row) && stamp.fence.isDurable() === true));
  }
  function readAdmissionCutAcknowledgement(characterID, opID, cutAtMs) {
    const point = readAdmissionSimulation(characterID), row = point.data;
    if (!point.success || !point.found || point.isCurrent?.() !== true ||
        !proveAdmissionCut(row, { opID, joinedAtMs: cutAtMs })) return { success: false, pending: true };
    return { success: true, durable: true, data: { opID, cutAtMs } };
  }

  function acceptedCutBeforeWork(row, member, nowMs) {
    const id = member.characterID, pendingCut = acceptedCutsPendingFence.get(id);
    const existing = holdOfRow(row);
    const retry = reason => { scheduleAt(id, nowMs + RETRY_MS); return { row, blocked: true, reason }; };
    const fence = () => proveAdmissionCut(row, pendingCut || accepted);
    if (pendingCut) {
      if (existing?.ref !== opRef(pendingCut.opID) || existing.cutAtMs !== pendingCut.joinedAtMs) {
        acceptedCutsPendingFence.delete(id);
        return retry("accepted cut changed before acknowledgement");
      }
      if (!fence()) return retry("accepted cut fence pending");
      acceptedCutsPendingFence.delete(id);
      return { row, blocked: false };
    }
    // Held members cause no Corp row/report read. A free member's lookup
    // reaches only its ledger point before discovering no op reservation.
    if (!acceptedOpOf || existing?.kind === "op" && !existing.endedAtMs) return { row, blocked: false };
    let accepted;
    try { accepted = acceptedOpOf(member); }
    catch (error) { return retry("accepted op lookup failed: " + error.message); }
    if (!accepted || accepted.state === "claim_only" || accepted.state === "released") return { row, blocked: false };
    if (accepted.state !== "accepted") return retry(accepted.reason || "accepted op pending");
    if (existing && !existing.endedAtMs && existing.ref !== opRef(accepted.opID)) return retry("another simulation hold still owns the member");
    // A pre-cut recipe stays owed under its original key and amount. A later
    // conflicting recipe is never silently shortened/erased by this proof.
    if (row.pending && Number(row.pending.windowEndMs) > accepted.joinedAtMs) return retry("pending career recipe crosses accepted cut");
    const next = closeIdleGap(withHold(row, { ref: opRef(accepted.opID), kind: "op", cutAtMs: accepted.joinedAtMs }));
    const saved = saveRow(next);
    if (!saved || saved.success !== true) return retry(saved?.errorMsg || "accepted cut save refused");
    row = next;
    acceptedCutsPendingFence.set(id, accepted);
    if (!fence()) return retry("accepted cut fence pending");
    acceptedCutsPendingFence.delete(id);
    return { row, blocked: false };
  }

  // One member's turn. Returns "settled" when a window closed, otherwise
  // what it did instead; every path leaves the member scheduled or dropped.
  async function settleDue(characterID, nowMs) {
    const member = store.getMember(characterID);
    if (!member || member.state !== "active") {
      acceptedCutsPendingFence.delete(characterID); admissionCutStamps.delete(characterID); lpSplitMarks.delete(characterID);
      // A member dismissed with a paid buyback still waiting to stock: the corp's payment goes back (A1-N1), once.
      if (member && await refundDepartedBuyback(characterID, member) === "retry") { scheduleAt(characterID, nowMs + RETRY_MS); return "retry"; }
      return "dropped";
    }
    const admissionPoint = acceptedOpOf ? readAdmissionSimulation(characterID) : null;
    if (admissionPoint && (!admissionPoint.success || !admissionPoint.found || admissionPoint.isCurrent?.() !== true)) { scheduleAt(characterID, nowMs + RETRY_MS); return "retry"; }
    let row = closeIdleGap(admissionPoint ? admissionPoint.data : store.getSimulation(characterID) || newRow(member, nowMs));
    const homeRecovery = recoverAcceptedHome(row, member);
    row = homeRecovery.row;
    if (homeRecovery.retryAtMs) { scheduleAt(characterID, homeRecovery.retryAtMs); return "retry"; }
    const acceptedCut = acceptedCutBeforeWork(row, member, nowMs);
    row = acceptedCut.row;
    if (acceptedCut.blocked) return "retry";
    // A member that stood still behind a hold that ended works again from now; that time is not paid.
    // This runs after the accepted-op check, so an op that still calls the member has taken the hold over.
    if (endedAndIdle(row)) {
      row = releaseEnded(row, nowMs);
      const saved = saveRow(row);
      if (!saved.success) throw new Error(saved.errorMsg);
      if (log) log.info(`[PlayerCorpSim] ${characterID} works again: its hold had ended, and nothing had released it`);
    }
    if (row.pending) {
      if (!moneyFlowEnabled()) {
        stats.parked += 1;
        scheduleAt(characterID, nowMs + PARK_MS);
        return "parked";
      }
      // C3 (finding 3): a pending window resumed after a crash consumes the
      // kill that was on the row (or the flight) when this settle took it
      // over - markHullLost's own pending mutation may already have made it
      // lost; this adds the shared pro-rata rule and lets finish clear it.
      const resumedKill = flightKillOf(characterID, row.serial) || row.killed || null;
      if (resumedKill) {
        row = { ...row, pending: withWindowKill(row.pending, resumedKill, row.pending.windowStartMs, row.pending.windowEndMs) };
      }
      return advance(row, member);
    }
    if (heldOnKitTrip(row)) {
      // Held on a ship pickup trip: no window, only its ship review (not in
      // flight: it reviews on docking). The held time is not a backlog.
      if (!(member.movement && member.movement.kind)) {
        Promise.resolve(members.reviewShip(characterID)).catch(() => {});
      }
      scheduleAt(characterID, queueAtOf(row, nowMs));
      return "held";
    }
    // The backlog a member may catch up on is capped; older time is skipped
    // (dynamicCorp: with a schedule only working time counts as backlog).
    const trimmed = trimOfflineBacklog(row, nowMs);
    if (trimmed.skippedMs > 0) {
      row = trimmed.row;
      // The cut window of a hold that ended was skipped too: release the hold here.
      if (endedAndIdle(row)) row = releaseEnded(row, Number(holdOfRow(row).endedAtMs));
      stats.skippedMs += trimmed.skippedMs;
      const saved = saveRow(row);
      if (!saved.success) throw new Error(saved.errorMsg);
      treasury.recordSkipped(row.corporationID, trimmed.skippedMs);
    }
    // the window starts when the member works, not when the last one ended.
    const windowStartMs = windowStartOf(row);
    if (windowStartMs > Number(row.settledThroughMs)) stats.offlineSkips += 1;
    const hold = holdOfRow(row);
    const cutAtMs = hold ? Number(hold.cutAtMs) || 0 : Infinity;
    if (windowStartMs >= cutAtMs) {
      // Called to an op or on a trip with no idle time left to settle: hold.
      scheduleAt(characterID, Infinity);
      return "held";
    }
    const windowEndMs = Math.min(windowEndFrom(row, windowStartMs), cutAtMs);
    if (windowEndMs > nowMs) {
      // Item 87: the window is OPEN. With flights on, a MINER's intent
      // (activity, site, the frozen plan) is taken and saved now, at the
      // window's start, and the mining flight undocks then. The settle at the
      // end reads it. A role member (combat/explorer/logistics, lane B) is
      // planned the same way: the frozen plan on row.flight.windowIntent, the
      // role flight ordered to the planned work system, and its returned
      // intent saved on row.flight.intent for the settle to book.
      if (flightsOn() && !hold && member.careerRole === "miner") {
        const intent = intentForWindow(row, windowStartMs, windowEndMs);
        if (!intent) {
          const flowingNow = moneyFlowEnabled();
          let planned = flowingNow
            ? await planWindow(row, member, windowStartMs, windowEndMs, flowingNow, nowMs)
            : null;
          if (stopped) return "stopped";
          row = withIntent(row, planned || { activity: "none", note: flowingNow ? idleNote(member) : "money flow is stopped" },
            windowStartMs, windowEndMs, nowMs);
          row = saveSettleIntent(row);
          const minerFlight = flightMinerRef();
          if (planned && planned.activity === "mining" && minerFlight) {
            const begun = minerFlight.beginWindow({ member, row, intent: row.flight.windowIntent, at: nowMs });
            if (begun && begun.success === false && log && begun.errorMsg !== "CORP_FLIGHT_NOT_DOCKED") {
              log.warn(`[PlayerCorpSim] ${characterID} window ${row.serial} flies virtual: ${begun.errorMsg}`);
            }
            // fixC2: the member rides a wing -> its frozen window is the WING's
            // site, re-planned with its own hull and roll before any work. What
            // it mined on grid stays its own (never re-sited).
            if (begun && begun.riding && begun.wingSite && !(planned.onGridOre && planned.onGridOre.length > 0)) {
              const aligned = await planWindow(row, member, windowStartMs, windowEndMs, flowingNow, nowMs,
                { ms: 0, ore: [] }, begun.wingSite);
              if (stopped) return "stopped";
              if (aligned && aligned.activity === "mining") {
                planned = aligned;
                row = withIntent(row, planned, windowStartMs, windowEndMs, nowMs);
                row = saveSettleIntent(row);
              } else if (typeof minerFlight.leaveWing === "function") {
                // fixR6 (FINAL-87 X1): this member cannot work the wing's site
                // (an ore-only miner on an ice wing, a belt taken or mined
                // out). It must not fly on with the wing and be booked there:
                // it leaves the wing now and flies its OWN frozen plan solo.
                const solo = minerFlight.leaveWing({ member, row, intent: row.flight.windowIntent, at: nowMs });
                if (solo && solo.success === false && log && solo.errorMsg !== "CORP_FLIGHT_NOT_DOCKED") {
                  log.warn(`[PlayerCorpSim] ${characterID} window ${row.serial} left the wing but flies virtual: ${solo.errorMsg}`);
                }
              }
            }
          }
        }
        scheduleAt(characterID, windowEndMs);
        return "early";
      }
      const role = flightsOn() && !hold ? roleFlightsOf(member) : null;
      if (role) {
        const intent = intentForWindow(row, windowStartMs, windowEndMs);
        if (!intent) {
          const flowingNow = moneyFlowEnabled();
          const planned = flowingNow
            ? await planWindow(row, member, windowStartMs, windowEndMs, flowingNow, nowMs)
            : null;
          if (stopped) return "stopped";
          row = withIntent(row, planned || { activity: "none", note: flowingNow ? idleNote(member) : "money flow is stopped" },
            windowStartMs, windowEndMs, nowMs);
          row = saveSettleIntent(row);
          // Only a window with booked work and a place for it flies: no
          // system means no work (or a kill's paper window), so the member
          // stays docked and the settle books the plan as usual.
          const workSystemID = toPositiveInt(planned && planned.systemID, 0);
          if (workSystemID && !(planned.outcome && planned.outcome.killed)) {
            const roles = flightRolesRef();
            const hull = activeHull(member);
            // fixR6 (FINAL-87 X2; design section 3): a combat MISSION window
            // flies to the agent's STATION (dock = accept) and back (dock =
            // deliver): the start names the agent's station, so the duty
            // intent is a mission intent lane C's touchpoint acts on. A plan
            // whose agent record cannot name a station keeps the duty flight.
            let missionIntent = null;
            if (planned.mission && combatMissions && typeof combatMissions.missionIntentFor === "function") {
              try { missionIntent = combatMissions.missionIntentFor(toPositiveInt(planned.mission.agentID, 0)) || null; } catch (_error) { missionIntent = null; }
            }
            const begun = roles.startForMember(member, {
              member,
              row,
              windowStartMs,
              windowEndMs,
              systemID: workSystemID,
              ...(missionIntent ? { mission: missionIntent } : {}),
              activity: planned.activity && planned.activity !== "none" ? planned.activity : undefined,
              hullTypeID: hull ? toPositiveInt(hull.typeID, 0) : 0,
              at: nowMs,
            }) || { success: false, errorMsg: "CORP_ROLE_NO_START" };
            saveRoleFlightIntent(characterID, begun.intent);
            if (begun.success === false && log && begun.errorMsg !== "CORP_FLIGHT_NOT_DOCKED") {
              log.warn(`[PlayerCorpSim] ${characterID} window ${row.serial} role flight virtual: ${begun.errorMsg}`);
            }
          }
        }
        scheduleAt(characterID, windowEndMs);
        return "early";
      }
      scheduleAt(characterID, windowEndMs);
      return "early";
    }
    // C3 (finding 3): the kill THIS settle may book is the one it saw when it
    // took the window's plan - the sim-row marker (markHullLost, the
    // onHullLost path) and/or the flight's member marker (the wing mirror).
    const settleKill = row.killed || null;
    const settleFlightKill = flightKillOf(characterID, row.serial);
    // Training is exact at any cadence; settling to now makes the member's
    // skills current for the trip.
    members.settleMember(characterID, nowMs);
    const flowing = moneyFlowEnabled();
    if (flowing && row.oreOutbox && row.oreOutbox.length > 0) row = await flushOutbox(row);
    let planned;
    let roleIntent = null;
    if (flightsOn() && member.careerRole === "miner") {
      // Item 87: consume the intent saved at the window's start. A window
      // with none (boot, catch-up after downtime) takes it now and saves it
      // first, so the plan is still frozen before any depletion. A watched
      // mining window is paid from the engine (onGrid take) and only its
      // UNWATCHED remainder is re-planned, from the same planner and key.
      const intent = intentForWindow(row, windowStartMs, windowEndMs);
      if (intent) {
        planned = intent.planned;
        if (planned && planned.activity === "mining" && onGrid) {
          const watched = onGrid.take(characterID, row.serial);
          if (watched && (watched.ms > 0 || (watched.ore || []).length > 0)) {
            planned = await planWindow(row, member, windowStartMs, windowEndMs, flowing, nowMs, watched);
          }
        }
      } else {
        planned = await planWindow(row, member, windowStartMs, windowEndMs, flowing, nowMs);
        row = withIntent(row, planned, windowStartMs, windowEndMs, nowMs);
        row = saveSettleIntent(row);
      }
      // fixC2: a member riding a wing works the wing's ONE duty site. Its own
      // frozen plan (or one saved before it was absorbed into the wing) is
      // re-planned at the lead's belt with its own hull and roll; the commit
      // then depletes and credits THAT belt. On-grid ore is never re-sited.
      const wingSite = wingSiteFor(characterID, member);
      if (wingSite && planned && planned.activity === "mining" &&
          !(planned.onGridOre && planned.onGridOre.length > 0) &&
          (toPositiveInt(planned.systemID, 0) !== toPositiveInt(wingSite.systemID, 0) ||
           toPositiveInt(planned.beltID || planned.siteID, 0) !== toPositiveInt(wingSite.beltID || wingSite.siteID, 0))) {
        const aligned = await planWindow(row, member, windowStartMs, windowEndMs, flowing, nowMs,
          { ms: 0, ore: [] }, wingSite);
        if (stopped) return "stopped";
        if (aligned && aligned.activity === "mining") {
          planned = aligned;
          row = withIntent(row, planned, windowStartMs, windowEndMs, nowMs);
          row = saveSettleIntent(row);
        }
      }
    } else if (flightsOn() && roleFlightsOf(member)) {
      // Item 87 [87-window-start]: a role window's plan was frozen at its
      // START (row.flight.windowIntent) and lane B's flight intent names the
      // system the member flew to (row.flight.intent). The settle books both:
      // a window with no saved intent (boot, catch-up) plans now and saves it
      // first, exactly as a miner's does.
      roleIntent = roleIntentForWindow(row, windowStartMs, windowEndMs);
      const intent = intentForWindow(row, windowStartMs, windowEndMs);
      if (intent) {
        planned = intent.planned;
      } else {
        planned = await planWindow(row, member, windowStartMs, windowEndMs, flowing, nowMs);
        row = withIntent(row, planned, windowStartMs, windowEndMs, nowMs);
        row = saveSettleIntent(row);
      }
    } else {
      planned = await planWindow(row, member, windowStartMs, windowEndMs, flowing, nowMs);
    }
    // C3 (finding 3): the kill this settle may book is the one it saw when it
    // fixed the window's plan (settleKill/settleFlightKill). A marker that
    // lands while the settle runs (finding 5/F10) is the next window's: it is
    // kept on the row and finish does not clear it. The roll's own loss shares
    // the same key, so a second booking is a replay.
    const windowKill = settleFlightKill || settleKill;
    if (windowKill && planned && planned.activity && planned.activity !== "none") {
      planned = withWindowKill(planned, windowKill, windowStartMs, windowEndMs);
    }
    // An explore run yields the thread between sites and cans (pace.js): a
    // member removed meanwhile closes no window. Holds that arrived are
    // deferred to the end of this turn (inFlight) as for any other await here.
    // Stopped meanwhile: the window is left as it was, to settle again after
    // the next start (a site already settled in the engine is found done).
    if (stopped) return "stopped";
    const still = store.getMember(characterID);
    if (!still || still.state !== "active" || toPositiveInt(still.corporationID, 0) !== toPositiveInt(member.corporationID, 0)) return "dropped";
    // The flight is where the window's work was: its saved system is the
    // booking's, whatever a settle-time planner would pick (lane B contract).
    // fixC2: a riding member flew the WING's journey, so the wing's site is the
    // truthful booking even when its own saved intent named another system.
    // fixR6 (FINAL-87 X1): a MINER is booked at the wing's system only when its
    // frozen plan really is at the wing's site (same belt/site). A plan the
    // wing's site could not replace (re-plan failed) keeps its own system, so
    // system, belt and rocks stay one truth and the real transaction accepts.
    let wingSiteAtSettle = flightsOn() ? wingSiteFor(characterID, member) : null;
    if (wingSiteAtSettle && member.careerRole === "miner" && planned && planned.activity === "mining" &&
        (toPositiveInt(planned.systemID, 0) !== toPositiveInt(wingSiteAtSettle.systemID, 0) ||
         toPositiveInt(planned.beltID || planned.siteID, 0) !== toPositiveInt(wingSiteAtSettle.beltID || wingSiteAtSettle.siteID, 0))) {
      wingSiteAtSettle = null;
    }
    const bookedSystemID = toPositiveInt(wingSiteAtSettle && wingSiteAtSettle.systemID, 0)
      || toPositiveInt(roleIntent && roleIntent.systemID, 0)
      || toPositiveInt(planned && planned.systemID, 0) || 0;
    if (planned && bookedSystemID && toPositiveInt(planned.systemID, 0) !== bookedSystemID) {
      planned = { ...planned, systemID: bookedSystemID };
    }
    // What cut the window: the hold's ref; cutByOp keeps the op's id for ops.
    const cutBy = hold && windowEndMs === cutAtMs ? hold.ref : null;
    const cutByOp = cutBy && hold.kind === "op" ? opIDOf(cutBy) || null : null;
    const cutMarks = { ...(cutBy ? { cutBy } : {}), ...(cutByOp ? { cutByOp } : {}) };
    const pending = planned && cutBy ? { ...planned, ...cutMarks } : planned;
    if (!pending || pending.activity === "none") {
      // Nothing to earn this window: close it now.
      return finish(row, member, {
        serial: row.serial,
        windowStartMs,
        windowEndMs,
        activity: "none",
        note: pending ? pending.note : flowing ? idleNote(member) : "money flow is stopped",
        // where a no-income window worked (a salvage run), or the role
        // flight's own system when the plan names none.
        ...(toPositiveInt(pending && pending.systemID, 0) || bookedSystemID ? { systemID: toPositiveInt(pending && pending.systemID, 0) || bookedSystemID } : {}),
        ...cutMarks,
        gross: 0,
        tax: 0,
        net: 0,
      }, flowing);
    }
    row = mergeForeignWrites({ ...row, pending });
    const saved = saveRow(row);
    if (!saved.success) throw new Error(saved.errorMsg);
    return advance(row, member);
  }

  // the working time (online, off break) from the window start to
  // now is the backlog; past MAX_CATCHUP_MS the oldest of it is skipped. Walks
  // the schedule's changes; a gap over a week is pre-skipped whole to bound it.
  const MAX_BACKLOG_WALK_MS = 7 * 24 * 60 * 60 * 1000;
  function trimOfflineBacklog(row, nowMs) {
    if (!scheduled()) {
      const behindMs = nowMs - Number(row.settledThroughMs);
      if (behindMs <= MAX_CATCHUP_MS) return { row, skippedMs: 0 };
      const skipped = behindMs - MAX_CATCHUP_MS;
      return { row: { ...row, settledThroughMs: Number(row.settledThroughMs) + skipped, skippedMs: (Number(row.skippedMs) || 0) + skipped }, skippedMs: skipped };
    }
    const id = row.characterID;
    let from = windowStartOf(row);
    let skipped = 0;
    if (nowMs - from <= MAX_CATCHUP_MS) return { row, skippedMs: 0 };
    if (nowMs - from > MAX_BACKLOG_WALK_MS) {
      skipped += nowMs - MAX_BACKLOG_WALK_MS - from;
      from = workStartAfter(id, nowMs - MAX_BACKLOG_WALK_MS);
    }
    const segments = [];
    let total = 0;
    for (let at = from, guard = 0; at < nowMs && guard < 400; guard += 1) {
      const state = schedule.stateAt(id, at);
      const next = schedule.nextChange(id, at);
      const end = Math.min(nowMs, next !== null && next !== undefined && next > at ? next : nowMs);
      if (state.online && !state.onBreak) {
        segments.push({ startMs: at, endMs: end });
        total += end - at;
      }
      at = end;
    }
    if (total <= MAX_CATCHUP_MS) {
      return skipped > 0 ? { row: { ...row, settledThroughMs: from, skippedMs: (Number(row.skippedMs) || 0) + skipped }, skippedMs: skipped } : { row, skippedMs: 0 };
    }
    let drop = total - MAX_CATCHUP_MS;
    let startMs = from;
    for (const segment of segments) {
      const length = segment.endMs - segment.startMs;
      if (drop >= length) { drop -= length; continue; }
      startMs = segment.startMs + drop;
      break;
    }
    skipped += total - MAX_CATCHUP_MS;
    return { row: { ...row, settledThroughMs: startMs, skippedMs: (Number(row.skippedMs) || 0) + skipped }, skippedMs: skipped };
  }

  // ---- planning ----

  function activeHull(member) {
    const hangar = Array.isArray(member.hangar) ? member.hangar : [];
    return member.activeHullID ? hangar.find((hull) => hull.hullID === member.activeHullID) || null : null;
  }

  // ladders are per corp, so the member's corp's ladders. A hull
  // flies the rung it was fitted for (Miner variants: rung id "miner_2_f123";
  // a refit to another step: "miner_2"), else the first rung on its hull type.
  function rungForHull(member, typeID, hull = null) {
    const ladder = ladders.getLadder(member.careerRole, member.corporationID);
    const own = rungOfHull(ladder, { typeID, rungID: hull ? hull.rungID : null });
    if (own) return own;
    for (const role of ladders.listCareers()) {
      const rung = ladders.getLadder(role, member.corporationID).find((entry) => entry.hullTypeID === typeID);
      if (rung) return rung;
    }
    return null;
  }

  function idleNote(member) {
    if (member.movement && member.movement.kind) return member.movement.kind === "podded" ? "flying its pod home" : "relocating to its base";
    if (waitingForBase(member)) return "waiting for a safe base";
    const activity = CAREER_ACTIVITY[member.careerRole];
    if (!activity) return `no idle work for a ${member.careerRole} yet`;
    if (activity === "manufacturing") return "no industry work available";
    if (!activeHull(member)) return `no ship to ${ACTIVITY_VERB[activity]} in`;
    return activity === "mining" ? "no mining fit" : `its ship cannot ${ACTIVITY_VERB[activity]}`;
  }

  // Trained levels by skill type ID, from the member's actor.
  function skillLevels(member) {
    const actor = members.getMemberActor(member.characterID);
    const levels = new Map();
    for (const entry of actor && Array.isArray(actor.pilotSkills) ? actor.pilotSkills : []) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      if (typeID) levels.set(typeID, Math.max(levels.get(typeID) || 0, Math.trunc(Number(entry.level) || 0)));
    }
    return { actor, levels };
  }

  // How far up its own ladder the member is: the highest rung whose skills it
  // has (-1 for none), and the share of the next rung's levels it has trained
  // (1 at the top).
  function ladderStanding(member, levels) {
    const ladder = ladders.getLadder(member.careerRole, member.corporationID);
    let metIndex = -1;
    for (const rung of ladder) {
      const requirements = Array.isArray(rung.requirements) ? rung.requirements : [];
      let need = 0;
      let have = 0;
      for (const requirement of requirements) {
        need += requirement.level;
        have += Math.min(levels.get(requirement.typeID) || 0, requirement.level);
      }
      if (have < need) return { metIndex, progress: need > 0 ? have / need : 1 };
      metIndex = rung.index ?? metIndex + 1;
    }
    return { metIndex, progress: 1 };
  }

  // The window's work, or null when it has none: a miner mines, a combat
  // pilot rats, an explorer explores, an industrialist builds. A member away
  // from home (relocating, or in its pod) does nothing.
  async function planWindow(row, member, windowStartMs, windowEndMs, flowing, nowMs, watchOverride, siteOverride = null) {
    if (!flowing) return null;
    // 73c: the member's drawn hull was destroyed on the combat picture between
    // windows. This window is the kill's: lost, no loot, bounty only for the
    // part worked before the kill; its own settle books the one loss under
    // this window's key (settleLoss).
    if (row.killed) return killedWindow(row, member, windowStartMs, windowEndMs, nowMs);
    if (member.movement && member.movement.kind) return null;
    if (waitingForBase(member)) return null;
    if (member.careerRole === "logistics" && salvageWork) return planSalvage(row, member, windowStartMs, windowEndMs, nowMs);
    if (member.careerRole === "explorer" && exploreWork) return planExplore(row, member, windowStartMs, windowEndMs, nowMs);
    const activity = CAREER_ACTIVITY[member.careerRole];
    if (!activity) return null;
    const key = windowKey(member.characterID, row.serial);
    const base = {
      key,
      characterID: member.characterID,
      serial: row.serial,
      windowStartMs,
      windowEndMs,
      activity,
      stage: "planned",
      plannedAtMs: nowMs,
    };
    if (activity === "manufacturing") return planManufacturing(row, member, base);
    const hull = activeHull(member);
    if (!hull) return null;
    const withHull = { ...base, shipTypeID: hull.typeID, shipName: hull.name || null };
    if (activity === "mining") return planMining(row, member, withHull, hull, nowMs, watchOverride, siteOverride);
    // A wing's site replaces the member's own choice: a forced system works
    // THAT system (own roll), never its own mission agent's station.
    const mission = activity === "ratting" && !siteOverride ? planMission(row, member, withHull, hull) : null;
    return mission || planFieldWork(row, member, withHull, hull, siteOverride);
  }

  // How far into a window a kill landed (0..1): the share the member worked
  // before its hull died, as rollWindow's workedShare does for a dice loss.
  function killShare(windowStartMs, windowEndMs, atMs) {
    const start = Number(windowStartMs) || 0;
    const end = Number(windowEndMs) || 0;
    const at = Number(atMs) || 0;
    if (!(end > start)) return 0;
    return Math.max(0, Math.min(1, (at - start) / (end - start)));
  }

  // 73c: the window of a hull killed between windows (markHullLost). It rolls
  // like any window, from the same seeded stream, then loses the hull: loot 0,
  // bounty only for the share before the kill (the dice-loss rule). A window
  // whose own roll already lost it keeps that roll's share; either way the
  // settle books one loss under this window's key.
  function killedWindow(row, member, windowStartMs, windowEndMs, nowMs) {
    const killed = row.killed || {};
    const careerActivity = CAREER_ACTIVITY[member.careerRole];
    const activity = careerActivity === "mining" || careerActivity === "manufacturing" || !careerActivity
      ? "ratting" : careerActivity;
    const systemID = toPositiveInt(killed.systemID, 0) || toPositiveInt(member.homeSystemID, 0);
    const hull = activeHull(member);
    let rolled = null;
    try {
      const hullClass = hull ? hullClassOf(toPositiveInt(hull.typeID, 0)) : null;
      const { levels } = skillLevels(member);
      rolled = hullClass ? rollWindow({
        activity,
        hullClass,
        security: systemSecurity(systemID),
        progress: ladderStanding(member, levels).progress,
        windowMs: windowEndMs - windowStartMs,
        random: createRandom(windowKey(member.characterID, row.serial)),
        riskMultiplier: riskMultiplier(),
      }) : null;
    } catch (_) {
      rolled = null;
    }
    const share = killShare(windowStartMs, windowEndMs, killed.atMs);
    const worked = rolled && rolled.lost ? Number(rolled.workedShare) || 0 : share;
    const bounty = rolled && rolled.activity === "ratting"
      ? (rolled.lost ? Number(rolled.bounty) || 0 : Math.round((Number(rolled.bounty) || 0) * share))
      : 0;
    return {
      key: windowKey(member.characterID, row.serial),
      characterID: member.characterID,
      serial: row.serial,
      windowStartMs,
      windowEndMs,
      activity,
      stage: "planned",
      plannedAtMs: nowMs,
      systemID: systemID || null,
      shipTypeID: toPositiveInt(killed.shipTypeID, 0) || (hull ? toPositiveInt(hull.typeID, 0) : 0) || null,
      outcome: {
        activity,
        lost: true,
        workedShare: Math.round(worked * 1000) / 1000,
        bounty,
        loot: 0,
        gross: bounty,
        rats: rolled && rolled.activity === "ratting" && rolled.band ? Math.round(bounty / AVERAGE_RAT_BOUNTY[rolled.band]) : 0,
      },
      note: `its hull was destroyed${systemID ? ` in ${systemName(systemID)}` : ""}`,
    };
  }

  // 73c: the drawn hull of a member between windows was destroyed on grid
  // (playerCorpCombatPresence reports it). One durable marker on the sim row:
  // the window it belongs to settles as lost and books the one loss under its
  // own key. A window already planned when the kill was reported (the kill
  // raced the plan) is made lost in place.
  function markHullLost(characterID, info = {}) {
    const id = toPositiveInt(characterID, 0);
    const row = id ? store.getSimulation(id) : null;
    if (!row) return { success: false, errorMsg: "PLAYER_CORP_SIM_NOT_FOUND" };
    if (row.killed) return { success: true, replayed: true };
    const killed = {
      atMs: Math.trunc(Number(info.atMs) || 0) || now(),
      systemID: toPositiveInt(info.systemID, 0) || null,
      shipTypeID: toPositiveInt(info.shipTypeID, 0) || null,
    };
    let next = { ...row, killed };
    // A kill reported AFTER the pending window ended (e.g. while its settle
    // ran) is the NEXT window's: it stays on the row for that window to book
    // (finding 5/F10) and must not mark this one lost - that would book the
    // same dead hull twice under two window keys.
    if (row.pending && killed.atMs <= Number(row.pending.windowEndMs)) {
      const pending = row.pending;
      const share = killShare(pending.windowStartMs, pending.windowEndMs, killed.atMs);
      const prior = pending.outcome || {};
      const bounty = prior.lost ? Number(prior.bounty) || 0 : Math.round((Number(prior.bounty) || 0) * share);
      next = { ...next, pending: { ...pending, outcome: { ...prior,
        activity: prior.activity || pending.activity,
        lost: true,
        workedShare: prior.lost ? prior.workedShare : Math.round(share * 1000) / 1000,
        bounty,
        loot: 0,
        gross: bounty } } };
    }
    const saved = saveRow(next);
    return saved && saved.success ? { success: true } : saved || { success: false, errorMsg: "PLAYER_CORP_SIM_WRITE_FAILED" };
  }

  // a logistics pilot's window is a salvage run off the corp's
  // To Salvage folder. The loot and salvage go to the corp hangar, not the
  // member's wallet, so the window earns no ISK and closes at once. The run
  // is safe to repeat after a restart: every transfer is keyed by its wreck
  // row, and the bookmark is deleted only once its wrecks are done.
  function planSalvage(row, member, windowStartMs, windowEndMs, nowMs) {
    const base = {
      key: windowKey(member.characterID, row.serial),
      characterID: member.characterID,
      serial: row.serial,
      windowStartMs,
      windowEndMs,
      plannedAtMs: nowMs,
      activity: "none",
    };
    let worked;
    try {
      const { levels } = skillLevels(member);
      worked = salvageWork.run({ member, skillLevels: levels });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] ${base.key} salvage run failed: ${error.message}`);
      worked = { worked: false, note: "salvage run failed" };
    }
    return { ...base, note: worked.note, ...(worked.systemID ? { systemID: worked.systemID } : {}) };
  }

  // an explorer's window is real off-grid site work. Loot goes to
  // the corp hangar, so the window earns no ISK and closes at once. Sites are
  // settled in eve.js's own state, so a repeat after a restart finds them done.
  // The run yields the thread between systems, sites and cans (pace.js).
  async function planExplore(row, member, windowStartMs, windowEndMs, nowMs) {
    const base = {
      key: windowKey(member.characterID, row.serial),
      characterID: member.characterID,
      serial: row.serial,
      windowStartMs,
      windowEndMs,
      plannedAtMs: nowMs,
      activity: "none",
    };
    let worked;
    try {
      const hull = activeHull(member);
      const rung = hull ? rungForHull(member, toPositiveInt(hull.typeID, 0)) : null;
      const { levels } = skillLevels(member);
      worked = await exploreWork.run({
        member,
        hull,
        rung,
        skillLevels: levels,
        windowMs: windowEndMs - windowStartMs,
        spread: toPositiveInt(member.actorNumber, 0) + row.serial,
        // The run hacks no more once the simulation stops (checked at its yields).
        shouldStop: () => stopped,
      });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] ${base.key} explore run failed: ${error.message}`);
      worked = { worked: false, note: "explore run failed" };
    }
    return { ...base, note: worked.note, ...(worked.systemID ? { systemID: worked.systemID } : {}) };
  }

  // The member's work area and its systems, or null when there is none
  // (no placement): { area, systems: [{ systemID, jumps }], allowed: Set }.
  function areaOf(member) {
    if (!workAreaOf || !areaSystems) return null;
    try {
      const area = workAreaOf(member);
      if (!area || !toPositiveInt(area.solarSystemID, 0)) return null;
      const systems = areaSystems(area) || [];
      return { area, systems, allowed: new Set(systems.map((entry) => toPositiveInt(entry.systemID, 0))) };
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] work area of ${member.characterID} unreadable: ${error.message}`);
      return null;
    }
  }

  // The danger map's answer for this mining window, or null without the seam:
  // the area's systems (or the systems in range of home), red/blocked skipped,
  // every one red -> wait, all red past ALL_RED_MINE_MS -> the least-attacked.
  function dangerMiningPick(member, work) {
    if (!danger) return null;
    let candidates = null;
    if (work) {
      candidates = work.systems.map((entry) => toPositiveInt(entry.systemID, 0)).filter(Boolean);
    } else {
      const home = toPositiveInt(member.homeSystemID, 0);
      if (!home || typeof idleMining.systemsInRange !== "function") return null;
      candidates = idleMining.systemsInRange(home, undefined).map((entry) => toPositiveInt(entry && entry.systemID, 0)).filter(Boolean);
    }
    if (!candidates || !candidates.length) return null;
    try {
      return danger.pickMining({ corporationID: member.corporationID, candidates, nowMs: now() });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] danger pick for ${member.characterID} failed: ${error.message}`);
      return null;
    }
  }

  // Every allowed system is red or blocked: the window waits (docked); it is
  // not a loss and no ore is rolled.
  function dangerWaitWindow(base, pick) {
    const minutes = Math.max(1, Math.round((Number(pick && pick.untilMs) - now()) / 60000));
    return { ...base, activity: "none",
      note: `every mining system is red or blocked; waiting ~${minutes} min`, allocations: [] };
  }

  // What idle mining is asked: inside the member's area, or around home, with
  // the danger filter applied: the all-red fallback system only when one was
  // picked, else every system green (and unblocked) for the corp's ids.
  function miningScope(member, work, pick = null) {
    const scope = !work ? { homeSystemID: toPositiveInt(member.homeSystemID, 0) }
      : { homeSystemID: toPositiveInt(work.area.solarSystemID, 0), jumpRange: work.area.radius };
    const allowed = work ? work.allowed : null;
    const fallback = pick && pick.mode === "allRedMine" ? toPositiveInt(pick.systemID, 0) : 0;
    if (!allowed && !danger) return scope;
    const corporationID = toPositiveInt(member.corporationID, 0);
    return {
      ...scope,
      allowSystem: (systemID) => {
        const id = toPositiveInt(systemID, 0);
        if (allowed && !allowed.has(id)) return false;
        if (!danger) return true;
        if (fallback) return id === fallback;
        try {
          return danger.isRedFor(corporationID, id) !== true && danger.isBlocked(id) !== true;
        } catch (_) {
          return true;
        }
      },
    };
  }

  // A miner whose area has no system at its floor has nothing to mine.
  function noAreaWindow(base) {
    return { ...base, activity: "none", note: "no system in its base's radius meets its floor", allocations: [] };
  }

  // Mining can lose the ship (step 5). Rolled once, with its own random
  // stream so the ore rolls of the window do not change; a lost window keeps
  // outcome { lost: true } and settles the loss like a ratting one.
  // windowMs: the time the loss is rolled over (a window partly mined in view
  // rolls only its virtual remainder; none left, no roll).
  function miningOutcome(base, hull, systemID, rolledMs = base.windowEndMs - base.windowStartMs) {
    if (!(rolledMs > 0)) return {};
    let hullClass = null;
    try {
      hullClass = miningHullClassOf(hull);
    } catch (_) {
      hullClass = null;
    }
    // The band follows the security the client shows (as the area's floor
    // does): 0.4499... is a 0.5 system, 0.03 a 0.1 one.
    const shown = tenthsOf(systemSecurity(toPositiveInt(systemID, 0)));
    const rolled = miningLoss({
      security: shown === null ? NaN : shown / 10,
      hullClass,
      windowMs: rolledMs,
      random: createRandom(`${base.key}:loss`),
      riskMultiplier: riskMultiplier(),
    });
    // The hull that mined, which may not be the active one (an ice or gas
    // trip flies another ship, and switching to it can fail).
    const hullItemID = toPositiveInt(hull && hull.itemID, 0);
    return rolled.lost ? { outcome: { lost: true, whenShare: rolled.whenShare, ...(hullItemID ? { hullItemID } : {}) } } : {};
  }

  function planMining(row, member, base, hull, nowMs, watchOverride = undefined, siteOverride = null) {
    // A wing's site is a belt the lead planned: no family choice can move it.
    const forced = siteOverride
      && toPositiveInt(siteOverride.systemID, 0)
      && (toPositiveInt(siteOverride.beltID, 0) || toPositiveInt(siteOverride.siteID, 0));
    if (forced) {
      // fixC3 (RV-87 70): an ice or gas wing works the lead's ice field / gas
      // site, in the member's own hull of that family; ore stays on the belt path.
      const family = String(siteOverride.resourceFamily || "").toLowerCase();
      if (family === "ice" || family === "gas") return planWingSiteMining(row, member, base, family, nowMs, siteOverride);
      return planOreMining(row, member, base, hull, nowMs, null, watchOverride, siteOverride);
    }
    if (miningChoice) {
      try {
        const chosen = planMiningByFamily(row, member, base, hull, nowMs, watchOverride);
        if (chosen) return chosen;
      } catch (error) {
        if (log && !miningChoiceWarned) {
          miningChoiceWarned = true;
          log.warn(`[PlayerCorpSim] ore/ice/gas choice failed, mining ore as before: ${error.message}`);
        }
      }
    }
    return planOreMining(row, member, base, hull, nowMs, null, watchOverride);
  }

  // (ice and gas mining, step 3): the families the member can
  // mine, best first (lib/mining/familyChooser); the first that finds
  // something to mine is the window's, flown in its ship. Null when there is
  // no choice to make (one ore ship, or no chooser): the caller mines ore.
  function planMiningByFamily(row, member, base, hull, nowMs, watchOverride = undefined) {
    // The member settled (and trained) just before this, so read it afresh.
    const attempts = miningChoice.attemptsFor(store.getMember(member.characterID) || member) || [];
    if (!attempts.length) return null;
    if (attempts.length === 1 && attempts[0].family === "ore" && attempts[0].hull && attempts[0].hull.hullID === hull.hullID) return null;
    let first = null;
    let skipped = null; // why an ice or gas choice was passed over
    for (const attempt of attempts) {
      if (!attempt || !attempt.hull || !attempt.rung) continue;
      const withHull = { ...base, shipTypeID: attempt.hull.typeID, shipName: attempt.hull.name || null };
      const planned = attempt.family === "ore"
        ? planOreMining(row, member, withHull, attempt.hull, nowMs, attempt.rung, watchOverride)
        : planSiteMining(row, member, withHull, attempt, nowMs);
      if (!planned) continue;
      if (planned.activity === "mining") {
        if (attempt.hull.hullID !== member.activeHullID && setActiveHull) {
          const set = setActiveHull(member.characterID, attempt.hull.hullID);
          if (set && set.success === false && log) log.warn(`[PlayerCorpSim] ${base.key}: active ship not switched: ${set.errorMsg}`);
        }
        return skipped ? { ...planned, minedNote: [planned.minedNote, skipped].filter(Boolean).join("; ") } : planned;
      }
      if (!first) first = planned;
      if (!skipped && attempt.family !== "ore" && planned.note) skipped = planned.note;
    }
    return first;
  }

  // fixC3 (RV-87 70): the wing's ice/gas site, planned with the member's OWN
  // attempt of that family (hull, rung, skills, roll). A member with no ship
  // for the family, or a site it cannot work, plans nothing (activity none):
  // the caller then keeps the member's own plan (as for an ore wing site).
  function planWingSiteMining(row, member, base, family, nowMs, siteOverride) {
    let attempts = [];
    try {
      attempts = (miningChoice && miningChoice.attemptsFor(store.getMember(member.characterID) || member)) || [];
    } catch (error) {
      attempts = [];
    }
    const attempt = attempts.find((entry) => entry && entry.family === family && entry.hull && entry.rung);
    if (!attempt) return { ...base, activity: "none", note: `no ${family} ship for the wing's site`, allocations: [] };
    const withHull = { ...base, shipTypeID: attempt.hull.typeID, shipName: attempt.hull.name || null };
    const planned = planSiteMining(row, member, withHull, attempt, nowMs, siteOverride);
    if (planned && planned.activity === "mining" && attempt.hull.hullID !== member.activeHullID && setActiveHull) {
      const set = setActiveHull(member.characterID, attempt.hull.hullID);
      if (set && set.success === false && log) log.warn(`[PlayerCorpSim] ${base.key}: active ship not switched: ${set.errorMsg}`);
    }
    return planned;
  }

  function planSiteMining(row, member, base, attempt, nowMs, siteOverride = null) {
    const actor = members.getMemberActor(member.characterID);
    const work = areaOf(member);
    if (work && work.systems.length === 0) return noAreaWindow(base);
    // A wing's site was chosen by the lead's own plan under the same rules.
    const pick = siteOverride ? null : dangerMiningPick(member, work);
    if (pick && pick.mode === "wait") return dangerWaitWindow(base, pick);
    const planned = idleMining.plan({
      resourceFamily: attempt.family,
      ...(siteOverride ? {
        forceSystemID: toPositiveInt(siteOverride.systemID, 0),
        forceSiteID: String(siteOverride.siteID),
        forceJumps: Math.max(0, Math.trunc(Number(siteOverride.jumps) || 0)),
      } : {}),
      corporationID: toPositiveInt(member.corporationID, 0),
      ...miningScope(member, work, pick),
      shipTypeID: attempt.hull.typeID,
      modules: attempt.rung.modules || [],
      charges: attempt.rung.charges || [],
      pilotSkills: actor && Array.isArray(actor.pilotSkills) ? actor.pilotSkills : [],
      windowMs: base.windowEndMs - base.windowStartMs,
      spread: toPositiveInt(member.actorNumber, 0) + row.serial,
      random: createRandom(base.key),
      nowMs,
    });
    if (!planned.success) {
      return { ...base, activity: "none", note: miningNote(planned.errorMsg), allocations: [] };
    }
    const where = planned.data.siteName || `a ${attempt.family === "gas" ? "gas site" : "ice field"}`;
    return {
      ...base,
      resourceFamily: attempt.family,
      corporationID: toPositiveInt(member.corporationID, 0),
      systemID: planned.data.systemID,
      siteID: planned.data.siteID,
      siteName: planned.data.siteName || null,
      // An ice field or gas site is neither a belt nor an ore anomaly (the row's kinds
      // are belt / anomaly / none).
      siteKind: "none",
      jumps: planned.data.jumps,
      minedMs: planned.data.minedMs,
      cyclesRun: planned.data.cyclesRun,
      allocations: planned.data.allocations,
      ...miningOutcome(base, attempt.hull, planned.data.systemID),
      minedNote: attempt.family === "gas" ? `harvested gas at ${where}` : `mined ice at ${where}`,
    };
  }

  function planOreMining(row, member, base, hull, nowMs, fittedRung = null, watchOverride = undefined, siteOverride = null) {
    const rung = fittedRung || rungForHull(member, toPositiveInt(hull.typeID, 0), hull);
    if (!rung || !Array.isArray(rung.modules) || rung.modules.length === 0) return null;
    const actor = members.getMemberActor(member.characterID);
    const work = areaOf(member);
    if (work && work.systems.length === 0) return noAreaWindow(base);
    // What the member mined on grid in this window, taken once: its time comes
    // off the virtual part and its ore is paid from the engine. The flights
    // settle takes it first and passes it in (watchOverride), so the take is
    // never repeated for one window.
    const watch = watchOverride !== undefined ? watchOverride : (onGrid ? onGrid.take(member.characterID, row.serial) : null);
    const watched = watch && (watch.ms > 0 || watch.ore.length > 0) ? watch : null;
    // The danger map decides before the belt pick (design gap 3). On-grid ore
    // is still paid when the virtual part waits. A wing's site was already
    // chosen by the lead's own plan under the same rules, so it is not re-rolled.
    const pick = siteOverride ? null : dangerMiningPick(member, work);
    if (pick && pick.mode === "wait") {
      if (watched && watched.ore.length > 0 && watched.systemID) {
        return {
          ...base,
          onGridMs: watched.ms,
          onGridOre: watched.ore,
          systemID: watched.systemID,
          beltID: watched.beltID,
          minedNote: `mined ${Math.max(1, Math.round(watched.ms / 60000))} min in view`,
          allocations: [],
        };
      }
      return dangerWaitWindow(base, pick);
    }
    const planned = idleMining.plan({
      corporationID: toPositiveInt(member.corporationID, 0),
      ...miningScope(member, work, pick),
      shipTypeID: hull.typeID,
      modules: rung.modules,
      charges: rung.charges || [],
      pilotSkills: actor && Array.isArray(actor.pilotSkills) ? actor.pilotSkills : [],
      windowMs: base.windowEndMs - base.windowStartMs,
      spread: toPositiveInt(member.actorNumber, 0) + row.serial,
      random: createRandom(base.key),
      nowMs,
      ...(watched ? { onGridMs: watched.ms, preferBeltID: watched.beltID } : {}),
      // fixC2: the wing's ONE duty site (the lead's belt), never re-chosen.
      ...(siteOverride ? {
        forceSystemID: toPositiveInt(siteOverride.systemID, 0),
        forceBeltID: toPositiveInt(siteOverride.beltID, 0) || toPositiveInt(siteOverride.siteID, 0),
        forceJumps: Math.max(0, Math.trunc(Number(siteOverride.jumps) || 0)),
      } : {}),
    });
    const inView = watched ? {
      onGridMs: watched.ms,
      onGridOre: watched.ore,
      minedNote: `mined ${Math.max(1, Math.round(watched.ms / 60000))} min in view`,
    } : {};
    if (!planned.success) {
      // Mined on grid, nothing left virtual: the on-grid ore is still paid.
      if (watched && watched.ore.length > 0 && watched.systemID) {
        return {
          ...base,
          ...inView,
          systemID: watched.systemID,
          beltID: watched.beltID,
          siteKind: "belt",
          allocations: [],
          // nothing was mined virtually: nothing to lose
        };
      }
      return { ...base, activity: "none", note: miningNote(planned.errorMsg), allocations: [] };
    }
    return {
      ...base,
      ...inView,
      systemID: planned.data.systemID,
      beltID: planned.data.beltID,
      // An ore-anomaly window is a site, not a belt: on-grid presence never
      // sends a squad to fly an anomaly's rocks (owner follow-up), and the
      // refusal note names a site.
      ...(planned.data.siteID ? { siteID: planned.data.siteID } : {}),
      // Where the window worked, for the member row (belt / ore anomaly, plus its name).
      siteKind: planned.data.siteKind || (planned.data.siteID ? "anomaly" : "belt"),
      ...(planned.data.siteName ? { siteName: planned.data.siteName } : {}),
      jumps: planned.data.jumps,
      minedMs: planned.data.minedMs,
      cyclesRun: planned.data.cyclesRun,
      allocations: planned.data.allocations,
      ...miningOutcome(base, hull, planned.data.systemID,
        watched ? Math.max(0, Number(planned.data.minedMs) || 0) : base.windowEndMs - base.windowStartMs),
    };
  }

  // Ratting works the lowest shown-security system of the member's area,
  // rotating between systems of equal security by window (step 5); exploration
  // keeps the home system. The outcome is rolled here, once, and saved before
  // anything happens.
  function fieldSystemOf(row, member, base, siteOverride = null) {
    const home = toPositiveInt(member.homeSystemID, 0);
    // A wing's shared site: the member works the lead's system, never its own.
    const forced = toPositiveInt(siteOverride && siteOverride.systemID, 0);
    if (forced) return { systemID: forced };
    if (base.activity !== "ratting") return { systemID: home };
    const work = areaOf(member);
    if (!work) return { systemID: home };
    const rated = work.systems
      .map((entry) => ({ systemID: toPositiveInt(entry.systemID, 0), value: tenthsOf(systemSecurity(entry.systemID)) }))
      .filter((entry) => entry.value !== null);
    if (rated.length === 0) return { systemID: 0, none: true };
    const lowest = Math.min(...rated.map((entry) => entry.value));
    const equal = rated.filter((entry) => entry.value === lowest);
    return { systemID: equal[Math.abs(Math.trunc(Number(row.serial) || 0)) % equal.length].systemID };
  }

  function planFieldWork(row, member, base, hull, siteOverride = null) {
    const hullClass = hullClassOf(toPositiveInt(hull.typeID, 0));
    const chosen = fieldSystemOf(row, member, base, siteOverride);
    if (chosen.none) return { ...base, activity: "none", note: "no system in its base's radius meets its floor" };
    const systemID = chosen.systemID;
    const { levels } = skillLevels(member);
    const outcome = hullClass
      ? rollWindow({
        activity: base.activity,
        hullClass,
        security: systemSecurity(systemID),
        progress: ladderStanding(member, levels).progress,
        windowMs: base.windowEndMs - base.windowStartMs,
        random: createRandom(base.key),
        riskMultiplier: riskMultiplier(),
      })
      : null;
    if (!outcome) {
      return { ...base, activity: "none", note: `a ${hull.name || "hull like its"} cannot ${ACTIVITY_VERB[base.activity]}` };
    }
    return { ...base, systemID: systemID || null, outcome };
  }

  // A combat pilot's window as a virtual daily mission for a Security agent near its base (b34, owner orders 46-49),
  // or null when there is none to run (switch off, hull class, level, no agent in range): the window then rats. The
  // outcome has planFieldWork's shape, so the tax, loss, SRP and ammo paths are the ratting ones.
  function planMission(row, member, base, hull) {
    if (!combatMissions) return null;
    try {
      if (combatMissions.enabled() !== true) return null;
      const hullClass = hullClassOf(toPositiveInt(hull.typeID, 0));
      const settings = combatMissions.settingsOf(toPositiveInt(member.corporationID, 0)) || {};
      const level = maxLevelFor({
        hullClass, t2: combatMissions.isT2(toPositiveInt(hull.typeID, 0)) === true, done: row.missionsDone, ownerMax: settings.maxLevel,
      });
      if (!level) return null;
      // 87 lane A v2: the agent range is the member's Center Radius when the dep
      // offers rangeFor(member); the member is passed to candidates as well.
      const ranged = typeof combatMissions.rangeFor === "function" ? combatMissions.rangeFor(member) : null;
      const rangeJumps = ranged == null || ranged === "" || !Number.isFinite(Number(ranged))
        ? settings.rangeJumps : Number(ranged);
      const near = combatMissions.candidates(toPositiveInt(member.homeSystemID, 0), rangeJumps, member);
      const chosen = chooseAgent({ ...near, rangeJumps, level, key: base.key });
      if (!chosen) return null;
      const agent = chosen.agent;
      const security = systemSecurity(agent.solarSystemID);
      const { levels } = skillLevels(member);
      const outcome = rollMission({
        level: agent.level,
        pay: combatMissions.payTable(),
        hullClass,
        security,
        progress: ladderStanding(member, levels).progress,
        windowMs: base.windowEndMs - base.windowStartMs,
        random: createRandom(base.key),
        riskMultiplier: riskMultiplier(),
        lpFactor: lpSecurityFactor(security),
        agent,
      });
      if (!outcome) return null;
      return {
        ...base,
        systemID: agent.solarSystemID,
        outcome,
        mission: { ...outcome.mission, issuerCorporationID: toPositiveInt(agent.corporationID, 0) },
        lp: outcome.lp,
        missionsDone: outcome.missionsDone,
      };
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] combat mission for ${member.characterID} unavailable: ${error.message}`);
      return null;
    }
  }

  async function planManufacturing(row, member, base) {
    if (!manufacturing) return { ...base, activity: "none", note: "no industry work available" };
    const { levels } = skillLevels(member);
    const standing = ladderStanding(member, levels);
    const planned = await manufacturing.plan({
      homeStationID: toPositiveInt(member.homeStationID, 0),
      levels: Object.fromEntries(Object.entries(INDUSTRY_SKILL_TYPE_IDS).map(([name, typeID]) => [name, levels.get(typeID) || 0])),
      rungIndex: standing.metIndex,
      windowMs: base.windowEndMs - base.windowStartMs,
      spread: toPositiveInt(member.actorNumber, 0) + row.serial,
    });
    if (!planned.success) return { ...base, activity: "none", note: manufacturingNote(planned.errorMsg) };
    return { ...base, systemID: toPositiveInt(member.homeSystemID, 0) || null, ...planned.data };
  }

  function manufacturingNote(errorMsg) {
    switch (errorMsg) {
      case "PLAYER_CORP_NOT_TRAINED_FOR_JOBS": return "not trained for any industry job yet";
      case "PLAYER_CORP_NO_PROFITABLE_JOB": return "nothing it can build turns a profit";
      case "PLAYER_CORP_MATERIALS_SHORT": return "LU stock is short of materials";
      case "PLAYER_CORP_MARKET_UNAVAILABLE": return "the market did not answer";
      default: return String(errorMsg || "built nothing").toLowerCase();
    }
  }

  function miningNote(errorMsg) {
    switch (errorMsg) {
      case "BELTS_OCCUPIED": return "every belt in range had a pilot in it";
      case "NO_ORE_IN_RANGE": return "no ore left in range";
      case "NO_MINING_FIT": return "its fit has no mining modules";
      case "NO_ORE_HOLD": return "its hull has no ore hold";
      case "NO_TIME_TO_MINE": return "too little time to fly to a belt and mine";
      // ice fields and gas sites (step 3).
      case "NO_ICE_IN_RANGE": return "no ice fields in range";
      case "ICE_FIELDS_OCCUPIED": return "every ice field in range had a pilot in it";
      case "NO_GAS_SITES": return "no scanned gas sites";
      case "NO_GAS_IN_RANGE": return "no scanned gas sites in range";
      case "GAS_SITES_OCCUPIED": return "every scanned gas site in range had a pilot in it";
      case "SITES_NEED_CORE": return "ice and gas mining are not in LU Corp yet";
      default: return String(errorMsg || "did not mine").toLowerCase();
    }
  }

  // ---- the stages ----

  function corpOf(member) {
    return getCorporationRecord(toPositiveInt(member.corporationID, 0)) || null;
  }

  function nameOf(member) {
    return String(member.pilot && member.pilot.characterName || member.characterID);
  }

  async function advance(rowArg, member) {
    let row = rowArg;
    const characterID = toPositiveInt(member.characterID, 0);
    const save = (pending) => {
      // finding 5/F10: every stage save re-reads the flight and kill marker
      // (the one-writer rule), so a flight write or kill that landed during
      // this stage's await is carried, never overwritten.
      row = mergeForeignWrites({ ...row, pending });
      const saved = saveRow(row);
      if (!saved.success) throw new Error(saved.errorMsg);
      return pending;
    };
    let pending = row.pending;
    // A buyback adds up to three steps inside the priced stage.
    for (let guard = 0; guard < STAGES.length + 4; guard += 1) {
      if (!moneyFlowEnabled()) {
        stats.parked += 1;
        scheduleAt(characterID, now() + PARK_MS);
        return "parked";
      }
      if (pending.stage === "planned") {
        const worked = await doWork(pending, member, save);
        if (worked.outcome === "retry") {
          scheduleAt(characterID, now() + RETRY_MS);
          return "retry";
        }
        if (worked.outcome === "abandoned") {
          // Nothing was built and every drawn input went back: the window
          // closes having earned nothing.
          return finish(row, member, { ...pending, activity: "none", note: worked.note, gross: 0, tax: 0, net: 0 }, true);
        }
        pending = save({ ...pending, ...worked.fields, stage: "mined" });
        continue;
      }
      if (pending.stage === "mined") {
        const corporation = corpOf(member);
        const taxRate = Math.max(0, Math.min(1, Number(corporation && corporation.taxRate) || 0));
        let sales = [];
        let marketAnswered = true;
        let gross = 0;
        if (pending.activity === "mining") {
          if (pending.ore && pending.ore.length > 0) {
            const priced = await oreMarket.price({ homeStationID: member.homeStationID, corporationID: member.corporationID, ore: pending.ore });
            sales = priced.data.sales;
            marketAnswered = priced.data.marketAnswered;
          }
          gross = roundIsk(sales.reduce((sum, sale) => sum + sale.value, 0));
        } else if (pending.activity === "manufacturing") {
          gross = roundIsk(Math.max(0, Number(pending.margin) || 0));
        } else {
          gross = roundIsk(pending.outcome ? pending.outcome.gross : 0);
        }
        const tax = roundIsk(gross * taxRate);
        // The corp's ore buyback, when it takes this window's ore: the member
        // is paid the buyback price, untaxed, and the ore goes to the corp
        // hangar instead of the market. The market sales stay recorded in case
        // the corp cannot pay.
        // idle ore always goes to the corp buyback (real market,
        // phase A): there is no seed pool to sell it into. Ore the buyback
        // cannot take earns nothing (see oreLeftBehind).
        const offer = pending.activity === "mining" && programs && gross > 0
          ? programs.buybackOffer({ corporationID: member.corporationID, value: gross, taxRate, always: true, baseSystemID: member.homeSystemID })
          : null;
        if (pending.activity === "mining" && gross > 0 && !(offer && offer.take)) {
          pending = save(oreLeftBehind({ ...pending, taxRate }, offer && offer.reason === "NO_OFFICE"
            ? "the ore had nowhere to go: the corp has no office at home"
            : "the ore had nowhere to go: no corp buyback"));
          continue;
        }
        // The wallet cap (see the top): asked once, here, and saved with the buyback.
        const decision = offer && offer.take && payGate ? payGate.check(member.characterID, member.corporationID) : null;
        const buyback = offer && offer.take
          ? {
            percent: offer.percent,
            mode: offer.mode,
            division: offer.division,
            hangarDivision: offer.hangarDivision,
            // Pinned with the offer, so a retry after an ambiguous write goes
            // to the same office even if a nearer one opens meanwhile.
            officeID: offer.officeID,
            value: offer.value,
            payment: offer.payment,
            marketNet: offer.marketNet,
            paid: false,
            ...(decision ? { walletCap: decision } : {}),
          }
          : null;
        if (buyback && decision && decision.pay === false) {
          pending = save(keptAtCap({ ...pending, stage: "priced", sales, marketAnswered, taxRate }, buyback, decision));
          continue;
        }
        // The corporation's LP tax on a mission's LP, locked in here like the ISK tax. `lp` becomes the member's net, so a
        // build without the share still posts the same amount under the same key.
        const lpTax = pending.mission && pending.lp > 0 && combatMissions && combatMissions.lpTax
          ? combatMissions.lpTax(toPositiveInt(member.corporationID, 0), corporation, pending.lp)
          : null;
        const lpMark = lpTax && lpTax.credit ? store.captureCareerPersistence?.() : null;
        pending = save({
          ...pending,
          ...(lpTax && lpTax.credit ? { lp: lpTax.net, lpShare: lpTax.tax, lpTaxRate: lpTax.rate, lpCorporationID: toPositiveInt(member.corporationID, 0) } : {}),
          stage: "priced",
          ...(pending.activity === "mining" ? { sales, marketAnswered, buyback } : {}),
          taxRate,
          gross: buyback ? buyback.payment : gross,
          tax: buyback ? 0 : tax,
          net: buyback ? buyback.payment : roundIsk(gross - tax),
          ...(offer && !offer.take && offer.reason === "NO_OFFICE" ? { buybackNote: "buyback needs a corp office at home" } : {}),
        });
        if (lpMark?.success === true) lpSplitMarks.set(characterID, { key: pending.key, fence: lpMark });
        continue;
      }
      if (pending.stage === "priced" && pending.buyback) {
        const step = await settleBuyback(pending, member, save);
        if (step === "retry") {
          scheduleAt(characterID, now() + RETRY_MS);
          return "retry";
        }
        pending = step;
        continue;
      }
      if (pending.stage === "priced") {
        if (pending.activity === "manufacturing") {
          const delivered = await manufacturing.deliverOutput(pending);
          if (!delivered.success) {
            scheduleAt(characterID, now() + RETRY_MS);
            return "retry";
          }
          pending = save({ ...pending, stage: "stocked" });
          continue;
        }
        if (pending.activity !== "mining") {
          // Bounties and loot are paid in ISK; nothing goes to stock.
          pending = save({ ...pending, stage: "stocked" });
          continue;
        }
        const outbox = [...(row.oreOutbox || [])];
        const sales = [];
        for (const sale of pending.sales || []) {
          if (sale.delivered) {
            sales.push(sale);
            continue;
          }
          const key = `${pending.key}:${sale.typeID}`;
          const delivered = await oreMarket.deliver(sale, key);
          if (delivered.success) sales.push({ ...sale, delivered: "stock" });
          else if (delivered.errorMsg === "PLAYER_CORP_MARKET_UNAVAILABLE") {
            outbox.push({
              key,
              stationID: sale.stationID,
              typeID: sale.typeID,
              quantity: sale.quantity,
              unitPrice: sale.unitPrice,
              createRow: sale.createRow,
            });
            sales.push({ ...sale, delivered: "outbox" });
          } else sales.push({ ...sale, delivered: "refused" });
        }
        if (outbox.length > MAX_ORE_OUTBOX && log) {
          log.warn(`[PlayerCorpSim] ore outbox for ${characterID} full; ${outbox.length - MAX_ORE_OUTBOX} delivery(ies) dropped`);
        }
        row = { ...row, oreOutbox: outbox.slice(-MAX_ORE_OUTBOX) };
        pending = save({ ...pending, stage: "stocked", sales });
        continue;
      }
      if (pending.stage === "stocked") {
        if (pending.net > 0) {
          const words = INCOME_WORDS[pending.activity] || "income";
          const paid = wallets.post({
            characterID,
            key: `${pending.key}:net`,
            amount: pending.net,
            reason: pending.buyback
              ? `Ore sold to the corp buyback at ${pending.buyback.percent}%`
              : `${words.charAt(0).toUpperCase()}${words.slice(1)}${pending.tax > 0 ? ` after ${Math.round(pending.taxRate * 1000) / 10}% corp tax` : ""}`,
            // Corp economy step 3a (E9): a buyback is a corp payment and repays the member's debt first.
            ...(pending.buyback ? { repay: true, corporationID: toPositiveInt(member.corporationID, 0) } : {}),
          });
          if (!paid.success) {
            if (log) log.warn(`[PlayerCorpSim] ${pending.key} wallet credit failed: ${paid.errorMsg}`);
            scheduleAt(characterID, now() + RETRY_MS);
            return "retry";
          }
        }
        // A mission's LP goes to the member's own LP wallet, once (its key is the window's).
        if (pending.mission && missionLpOf(pending) > 0 && combatMissions) {
          // The corp's share goes first: the member's durable credit below fences the one LP wallet table, so it saves both.
          if (pending.lpShare > 0) {
            // The split must be on disk before either credit, or a restart could price it again at another rate.
            if (!lpSplitDurable(characterID, pending, save)) {
              scheduleAt(characterID, now() + RETRY_MS);
              return "retry";
            }
            const credited = combatMissions.postCorpLp({
              corporationID: pending.lpCorporationID,
              issuerCorporationID: pending.mission.issuerCorporationID,
              lp: pending.lpShare,
              key: `${pending.key}:lp:corp`,
            });
            if (!credited || credited.success !== true) {
              if (log) log.warn(`[PlayerCorpSim] ${pending.key} corp LP credit failed: ${credited && credited.errorMsg}`);
              scheduleAt(characterID, now() + RETRY_MS);
              return "retry";
            }
          }
          // Posted even when the whole amount is the corp's: it is what saves the corp's credit.
          const posted = combatMissions.postLp({
            characterID,
            issuerCorporationID: pending.mission.issuerCorporationID,
            lp: pending.lp,
            key: `${pending.key}:lp`,
          });
          if (posted && posted.errorMsg === "IDEMPOTENCY_KEY_REUSED") {
            // Paid under an earlier pricing of this window (a crash before the split was on disk): never a second credit.
            if (log) log.warn(`[PlayerCorpSim] ${pending.key} LP was already credited under an earlier split; not credited again`);
          } else if (!posted || posted.success !== true) {
            // X1-a: a bounded fence still pending is a wait, not a failure: no WARN, the same key retries (its receipt makes the credit once).
            if (log && !(posted && posted.pending === true)) log.warn(`[PlayerCorpSim] ${pending.key} LP credit failed: ${posted && posted.errorMsg}`);
            scheduleAt(characterID, now() + RETRY_MS);
            return "retry";
          }
        }
        pending = save({ ...pending, stage: "paid" });
        continue;
      }
      if (pending.stage === "paid") {
        let taxPosted = false;
        if (pending.tax > 0) {
          const posted = await postTax(member, pending);
          if (!posted.success) {
            scheduleAt(characterID, now() + RETRY_MS);
            return "retry";
          }
          taxPosted = !posted.sink;
        }
        pending = save({ ...pending, stage: "taxed", taxPosted });
        continue;
      }
      if (pending.stage === "taxed") {
        return finish(row, member, pending, true);
      }
      throw new Error(`unknown stage ${pending.stage}`);
    }
    throw new Error(`window ${pending.key} did not settle`);
  }

  // The window's work, from the planned stage. Resolves { outcome: "done",
  // fields } to record with the "mined" stage, "retry", or "abandoned" with
  // a note when a manufacturing batch could not start.
  function mergeOre(left, right) {
    const byType = new Map();
    for (const line of [...(left || []), ...(right || [])]) {
      const typeID = toPositiveInt(line && line.typeID, 0);
      const quantity = toPositiveInt(line && line.quantity, 0);
      if (typeID && quantity) byType.set(typeID, (byType.get(typeID) || 0) + quantity);
    }
    return [...byType].map(([typeID, quantity]) => ({ typeID, quantity })).sort((a, b) => a.typeID - b.typeID);
  }

  async function doWork(pending, member, save) {
    const characterID = toPositiveInt(member.characterID, 0);
    if (pending.activity === "mining") {
      const committed = idleMining.commit(pending, now());
      if (!committed.success) return { outcome: "retry" };
      const watchedRefusal = committed.data.refused === "SCENE_ACTIVE" && pending.onGridMs > 0;
      // A lost mining window (step 5): the belt is depleted as planned, but
      // the ore went down with the ship, and the loss is recorded once. A
      // trip the belt or site refused never mined, so nothing is lost.
      if (pending.outcome && pending.outcome.lost && !committed.data.refused) {
        const settled = settleLoss(pending, characterID);
        const ship = pending.shipName || "ship";
        return {
          outcome: "done",
          fields: {
            ...settled.fields,
            // what was mined in view is real ore from the engine: kept
            ore: mergeOre([], pending.onGridOre),
            minedNote: null,
            ...(settled.fields.lossRecorded ? { note: `lost its ${ship} mining in ${systemName(pending.systemID)}` } : {}),
          },
        };
      }
      return {
        outcome: "done",
        fields: {
          ore: mergeOre(committed.data.ore, pending.onGridOre),
          // A system somebody was still in cannot take the virtual part (the
          // roids live in the scene): only what was mined in view is paid.
          ...(watchedRefusal ? { note: "watched: only the time it was seen mining is paid (the rest of the window could not be mined unseen)" } : {}),
          ...(committed.data.refused && !watchedRefusal ? { note: committed.data.siteGone
            ? `the ${pending.resourceFamily === "gas" ? "gas site" : "ice field"} was gone`
            : `the ${pending.siteID ? "site" : "belt"} refused the trip (${committed.data.refused})` } : {}),
        },
      };
    }
    if (pending.activity === "manufacturing") {
      if (pending.short) {
        const returned = await manufacturing.returnInputs(pending, pending.short.drawn || []);
        return returned.success ? { outcome: "abandoned", note: manufacturingNote("PLAYER_CORP_MATERIALS_SHORT") } : { outcome: "retry" };
      }
      const drawn = await manufacturing.drawInputs(pending);
      if (drawn.success) return { outcome: "done", fields: {} };
      if (drawn.errorMsg !== "PLAYER_CORP_MATERIALS_SHORT") return { outcome: "retry" };
      // Record what was drawn before giving it back, so a restart returns
      // exactly that and never draws the rest.
      const short = { typeID: drawn.data.typeID, stationID: drawn.data.stationID, drawn: drawn.data.drawn };
      const recorded = save({ ...pending, short });
      return doWork(recorded, member, save);
    }
    // Ratting and exploration: the rolled loss, recorded once under the
    // window's key. The pod flies home and the member rebuys from its wallet.
    const outcome = pending.outcome || {};
    if (!outcome.lost) return { outcome: "done", fields: {} };
    return { outcome: "done", fields: settleLoss(pending, characterID).fields };
  }

  // Records a window's rolled loss (ratting, exploration, mining) under the
  // window's key, once: a retry finds the loss already on the member.
  function settleLoss(pending, characterID) {
    const current = store.getMember(characterID);
    if (current && current.lastLoss && current.lastLoss.key === pending.key) {
      return { fields: { lossRecorded: true } };
    }
    const hullItemID = toPositiveInt(pending.outcome && pending.outcome.hullItemID, 0);
    const lost = members.recordLoss({ characterID, solarSystemID: pending.systemID, key: pending.key, ...(hullItemID ? { hullItemID } : {}) });
    if (lost && lost.success) return { fields: { lossRecorded: true } };
    const errorMsg = lost && lost.errorMsg || "PLAYER_CORP_LOSS_FAILED";
    if (HULL_ALREADY_GONE.has(errorMsg)) {
      return { fields: { lossRecorded: false, note: "its ship was already gone" } };
    }
    if (log) log.warn(`[PlayerCorpSim] ${pending.key} loss not recorded: ${errorMsg}`);
    return { fields: { lossRecorded: false, note: `loss not recorded (${errorMsg})` } };
  }

  // A buyback window's priced stage: the corp pays, then the ore goes into
  // the corp hangar, each keyed by the window and saved before the next. A
  // corp that cannot pay, or whose office is gone (the payment refunded), sells
  // the ore to the market instead. Resolves the next pending or "retry".
  async function settleBuyback(pendingArg, member, save) {
    let pending = pendingArg;
    const buyback = pending.buyback;
    const request = {
      corporationID: member.corporationID,
      characterID: member.characterID,
      name: nameOf(member),
      key: pending.key,
      systemID: pending.systemID,
      quantity: (pending.ore || []).reduce((sum, entry) => sum + (Number(entry.quantity) || 0), 0),
      ...buyback,
    };
    if (!buyback.paid) {
      // A decision of the wallet cap is on disk before the debit (see the top); pending is a retry.
      if (buyback.walletCap && !durableNow(pending.key)) return "retry";
      const paid = await programs.payBuyback(request);
      if (paid.success) return save({ ...pending, buyback: { ...buyback, paid: true } });
      if (paid.retry) return "retry";
      return save(toMarketSale(pending, paid.errorMsg === "PLAYER_CORP_PROGRAMS_FUNDS"
        ? "the corp could not pay its buyback, so it sold to the market"
        : "the buyback was refused, so it sold to the market"));
    }
    if (!buyback.refunding) {
      const stocked = programs.stockBuyback({ ...request, ore: pending.ore || [] });
      if (stocked.success) {
        const next = save({ ...pending, stage: "stocked", buyback: { ...buyback, stocked: true } });
        programs.releaseBuybackReceipt(pending.key, member.corporationID);
        return next;
      }
      if (stocked.retry) return "retry";
      // Kept at the wallet cap: the corp paid nothing, so there is nothing to refund.
      if (buyback.kept) return save(toMarketSale(pending, "the corp hangar could not take the ore, so it sold to the market"));
      if (log) log.warn(`[PlayerCorpSim] ${pending.key} buyback ore not stocked: ${stocked.errorMsg}; refunding the corp`);
      pending = save({ ...pending, buyback: { ...buyback, refunding: true } });
    }
    const refunded = await programs.refundBuyback(request);
    if (!refunded.success && refunded.retry) return "retry";
    return save(toMarketSale(pending, "the corp hangar could not take the ore, so it sold to the market"));
  }

  // A buyback window whose member is at its wallet cap (or left the corp): the
  // ore goes to the corp hangar as any buyback's (paid: no payment to make),
  // and the member is paid nothing.
  function keptAtCap(pending, buyback, decision) {
    return { ...pending, buyback: { ...buyback, payment: 0, paid: true, kept: decision.why }, gross: 0, tax: 0, net: 0 };
  }

  // The members table handed to the save journal: true when durable now (or no fence).
  function durableNow(key, what = "buyback decision") {
    if (!durable) return true;
    let fenced;
    try {
      fenced = durable();
    } catch (error) {
      fenced = { success: false, errorMsg: error.message };
    }
    if (fenced && fenced.success === true && fenced.durable !== false && fenced.pending !== true) return true;
    if (log && !(fenced && fenced.success === true && fenced.pending === true)) {
      log.warn(`[PlayerCorpSim] ${key} ${what} not durable yet: ${(fenced && fenced.errorMsg) || "fence failed"}; retried`);
    }
    return false;
  }

  // True once the journal holds the batch with this window's LP split. It waits for that batch only: the members table
  // as a whole is seldom clean (other members' windows, wallets, ops).
  function lpSplitDurable(characterID, pending, save) {
    if (lpSplitMarks.get(characterID)?.key !== pending.key) {
      // Not marked by this process (loaded after a restart): written again under a new mark.
      const fence = store.captureCareerPersistence?.();
      if (fence?.success !== true) return durableNow(pending.key, "LP split");
      save(pending);
      lpSplitMarks.set(characterID, { key: pending.key, fence });
    }
    const queued = store.queueCareerRows?.();
    // Queued fences switched off: the whole-table fence, which then writes at once.
    if (!queued || queued.errorMsg === "CAREER_QUEUE_UNSUPPORTED") return durableNow(pending.key, "LP split");
    if (lpSplitMarks.get(characterID).fence.isDurable() === true) return true;
    if (queued.success !== true && log) log.warn(`[PlayerCorpSim] ${pending.key} LP split not durable yet: ${queued.errorMsg}; retried`);
    return false;
  }

  // A window that was to sell to the corp sells to the market after all.
  // there is no seed pool to sell to (real market, phase A), so
  // the ore stays behind and the window earns nothing for it.
  function toMarketSale(pending, note) {
    return oreLeftBehind(pending, note.replace(/, so it sold to the market$/, ", so the ore was left behind"));
  }

  function oreLeftBehind(pending, note) {
    return { ...pending, stage: "priced", buyback: null, buybackNote: note, sales: [], gross: 0, tax: 0, net: 0 };
  }

  // A mission window's whole LP: the member's net plus the corporation's share.
  function missionLpOf(window) {
    return (Number(window.lp) || 0) + (Number(window.lpShare) || 0);
  }

  // The window's work in a few words, for the roster and the tax line.
  function summarize(window) {
    const where = window.systemID ? ` in ${systemName(window.systemID)}` : "";
    const ship = window.shipName || "ship";
    if (window.activity === "ratting" && window.mission) {
      const share = window.lpShare > 0 ? ` (${window.lpShare} LP to the corp)` : "";
      return `Ran a Level ${window.mission.level} mission${where}${window.lossRecorded ? `, lost its ${ship}` : missionLpOf(window) > 0 ? ` for ${missionLpOf(window)} LP` : ""}${share}`;
    }
    if (window.activity === "ratting") {
      const rats = window.outcome ? window.outcome.rats : 0;
      return `Ratted${where}: ${rats} rat${rats === 1 ? "" : "s"}${window.lossRecorded ? `, lost its ${ship}` : ""}`;
    }
    if (window.activity === "exploration") {
      return `Explored${where}${window.lossRecorded ? `, lost its ${ship} and the loot` : ""}`;
    }
    if (window.activity === "manufacturing") {
      return `Built ${Number(window.quantity || 0).toLocaleString("en-US")} x ${window.productName || window.productTypeID}`;
    }
    if (window.activity === "mining" && window.lossRecorded) {
      const what = window.resourceFamily === "gas" ? "gas harvesting" : window.resourceFamily === "ice" ? "ice mining" : "mining";
      return `Lost its ${ship} ${what}${where}`;
    }
    if (window.activity === "mining" && window.buyback) {
      // ice and gas trips (step 3) say what they mined.
      const what = window.resourceFamily === "gas" ? "Harvested gas" : window.resourceFamily === "ice" ? "Mined ice" : "Mined";
      // Kept at the member's wallet cap (keptAtCap).
      if (window.buyback.kept) return `${what}${where}, stocked unpaid in the corp hangar`;
      return `${what}${where}, sold to the corp buyback at ${window.buyback.percent}%`;
    }
    return null;
  }

  async function postTax(member, pending) {
    const corporationID = toPositiveInt(member.corporationID, 0);
    const where = pending.systemID ? ` in ${systemName(pending.systemID)}` : "";
    const what = pending.activity === "manufacturing"
      ? `${INCOME_WORDS.manufacturing} on ${Number(pending.quantity || 0).toLocaleString("en-US")} x ${pending.productName || pending.productTypeID}`
      : `${INCOME_WORDS[pending.activity] || "income"}${where}`;
    let result;
    try {
      result = await corpWallet.adjust(corporationID, deps.walletLayout ? deps.walletLayout.keyFor(corporationID, "taxIncome") : TAX_DIVISION, pending.tax, {
        description: `Corporation tax: ${nameOf(member)}, ${what} (${Math.round(pending.taxRate * 1000) / 10}% of ${pending.gross.toLocaleString("en-US")} ISK)`,
        entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
        ownerID1: toPositiveInt(member.characterID, 0),
        ownerID2: corporationID,
        referenceID: toPositiveInt(member.characterID, 0),
      }, { commandID: `${pending.key}:tax`, source: "player-corp-member-tax" });
    } catch (error) {
      // A throw from the wallet authority (a FLUSH_ERROR save timeout, say) may still have committed the move: the retry below re-sends
      // it under the same `${pending.key}:tax` command ID, which the authority answers from its receipt, so the tax is posted once. The
      // fixed 'unsure' wording is the one the boot pin 'wallet/scheduler non-ok outcome handled' looks for after a non-ok wallet outcome;
      // its fixed-text regex takes a whole ISK amount, so the text rounds (a 2-dp ISK tax prints whole) while the posted amount is unchanged.
      if (log) log.warn(`[PlayerCorpSim] ${pending.key} fund move of ${Math.round(pending.tax)} ISK unsure: ${error.message} (tax post, retried under ${pending.key}:tax)`);
      return { success: false };
    }
    if (result && result.success) return { success: true };
    const errorMsg = result && result.errorMsg || "CORP_TAX_FAILED";
    if (isUnpayableTaxError(errorMsg)) {
      // The member paid it; with no corporation to receive it, it is a sink.
      if (log) log.warn(`[PlayerCorpSim] ${pending.key} tax had no corporation to receive it: ${errorMsg}`);
      return { success: true, sink: true };
    }
    // Same fixed wording: an error answer that is not a definite refusal may have committed the move, and the retry reuses the command ID
    // (the amount is printed whole, as the pin's fixed-text regex takes an integer; the posted amount is unchanged).
    if (log) log.warn(`[PlayerCorpSim] ${pending.key} fund move of ${Math.round(pending.tax)} ISK unsure: ${errorMsg} (tax post, retried under ${pending.key}:tax)`);
    return { success: false };
  }

  // Closes the window: records it in the treasury, advances the member to the
  // next serial and schedules it.
  // The activity log must never break a settlement: a throw in it is logged and the window goes on.
  function noteActivity(member, window, summary) {
    try {
      corpActivity.note(member, window, summary);
    } catch (error) {
      if (log) log.warn(`[CorpActivity] note failed: ${error.message}`);
    }
  }
  function flushActivity() {
    try {
      corpActivity.flush(now());
    } catch (error) {
      if (log) log.warn(`[CorpActivity] flush failed: ${error.message}`);
    }
  }

  function finish(rowArg, member, window, flowing) {
    const characterID = toPositiveInt(member.characterID, 0);
    lpSplitMarks.delete(characterID);
    const buyback = window.activity === "mining" && window.buyback ? window.buyback : null;
    // A window kept at the wallet cap sold nothing: no buyback sale, and it counts as mining (keptAtCap).
    const sold = buyback && !buyback.kept ? buyback : null;
    if (sold) {
      const quantity = (window.ore || []).reduce((sum, entry) => sum + (Number(entry.quantity) || 0), 0);
      const recorded = programs.recordBuyback({
        corporationID: member.corporationID,
        characterID,
        name: nameOf(member),
        key: window.key,
        quantity,
        value: buyback.value,
        paid: buyback.payment,
        percent: buyback.percent,
        marketNet: buyback.marketNet,
        atMs: window.windowEndMs,
      });
      if (!recorded.success) throw new Error(recorded.errorMsg);
    }
    if (window.activity !== "none" || window.gross > 0) {
      const recorded = treasury.recordWindow({
        corporationID: member.corporationID,
        characterID,
        name: nameOf(member),
        serial: window.serial,
        key: window.key,
        activity: sold ? "buyback" : window.activity,
        // the hull flown, for the ammo the window burns (lib/jobs/ammoUse).
        shipTypeID: window.shipTypeID || null,
        gross: window.gross || 0,
        tax: window.taxPosted === false ? 0 : window.tax || 0,
        net: window.net || 0,
        windowEndMs: window.windowEndMs,
        systemID: window.systemID,
        kills: window.activity === "ratting" && window.outcome ? window.outcome.rats : 0,
        ...(window.mission && missionLpOf(window) > 0 ? { lp: missionLpOf(window), lpShare: Number(window.lpShare) || 0 } : {}),
      });
      if (!recorded.success) throw new Error(recorded.errorMsg);
    }
    const summary = summarize(window);
    noteActivity(member, window, summary);
    // A hold that ended while its cut window was still settling: idle work
    // resumes from the hold's end, not from the cut.
    const hold = holdOfRow(rowArg);
    const holdEndedAtMs = hold && Number(hold.endedAtMs) > 0 ? Number(hold.endedAtMs) : 0;
    const heldMs = Math.max(0, holdEndedAtMs - window.windowEndMs);
    // Item 87 (C3): the flight belongs to the flight writers. Re-read it now
    // instead of writing back the copy this settle read before its awaits (a
    // kill that landed meanwhile must survive), and spend only the intent of
    // the window being closed.
    const latest = store.getSimulation(characterID);
    const latestFlight = latest && latest.flight ? latest.flight : (rowArg.flight || null);
    const spentFlight = latestFlight
      ? (Number(latestFlight.windowIntent && latestFlight.windowIntent.serial) === Number(window.serial)
        ? { ...latestFlight, windowIntent: null } : latestFlight)
      : null;
    // 73c/C3 (finding 3): clear only the marker THIS window consumed (the one
    // settleKill saw when the window's plan was fixed). A kill reported while
    // the settle ran belongs to the next window: it stays on the row for it to
    // book (finding 5/F10).
    const priorKilled = rowArg.killed || null;
    const latestKilled = latest && latest.killed ? latest.killed : null;
    const sameMarker = (left, right) => Boolean(left && right
      && Number(left.atMs) === Number(right.atMs) && Number(left.systemID || 0) === Number(right.systemID || 0));
    let killedNext;
    if (priorKilled && window.killConsumed === true) {
      killedNext = latestKilled && !sameMarker(latestKilled, priorKilled) ? latestKilled : null;
    } else {
      killedNext = latestKilled || priorKilled || null;
    }
    const row = {
      ...(holdEndedAtMs ? withHold(rowArg, null) : rowArg),
      ...(spentFlight ? { flight: spentFlight } : {}),
      serial: rowArg.serial + 1,
      settledThroughMs: Math.max(window.windowEndMs, holdEndedAtMs),
      ...(holdEndedAtMs ? addHeldTime(rowArg, hold.kind, heldMs) : {}),
      pending: null,
      ...(killedNext ? { killed: killedNext } : (priorKilled || latestKilled) ? { killed: null } : {}),
      // The share of missions done, summed: a window's share of one mission (its pay is pro rata) or its worked part when lost.
      ...(window.mission ? { missionsDone: Math.round(((Number(rowArg.missionsDone) || 0) + (Number(window.missionsDone) || 0)) * 1000) / 1000 } : {}),
      lastWindow: {
        serial: window.serial,
        ...(window.mission ? { mission: { agentID: window.mission.agentID, level: window.mission.level, lp: missionLpOf(window) } } : {}),
        activity: window.activity,
        // what an ice or gas trip mined, then why it earned nothing.
        note: [window.minedNote, window.note || window.buybackNote].filter(Boolean).join("; ") || null,
        systemID: window.systemID || null,
        // b33: where it mined and in what hull, for the next window's presence.
        ...(window.beltID ? { beltID: window.beltID } : {}),
        // An ore-anomaly window is a site: on-grid presence never sends a
        // squad to fly an anomaly's rocks (the plan's beltID there is the
        // site's anchor ID).
        ...(window.siteID ? { siteID: window.siteID } : {}),
        // Where the window worked, for the corp window's member row.
        ...(window.siteKind ? { siteKind: window.siteKind } : {}),
        ...(window.siteName ? { siteName: window.siteName } : {}),
        ...(window.shipTypeID ? { shipTypeID: window.shipTypeID } : {}),
        ...(buyback ? { buyback: { percent: buyback.percent, value: buyback.value, payment: buyback.payment, ...(buyback.kept ? { kept: buyback.kept } : {}) } } : {}),
        ore: window.ore || [],
        gross: window.gross || 0,
        tax: window.tax || 0,
        net: window.net || 0,
        cyclesRun: window.cyclesRun || 0,
        windowStartMs: window.windowStartMs,
        windowEndMs: window.windowEndMs,
        summary,
        ...(window.cutBy ? { cutBy: window.cutBy } : {}),
        ...(window.cutByOp ? { cutByOp: window.cutByOp } : {}),
        lost: window.lossRecorded === true,
        ...(window.outcome && window.activity !== "mining" ? { bounty: window.outcome.bounty, loot: window.outcome.loot, rats: window.outcome.rats } : {}),
        ...(window.activity === "manufacturing"
          ? { productTypeID: window.productTypeID, productName: window.productName, quantity: window.quantity, runs: window.runs }
          : {}),
      },
    };
    // a hold that outlasts the member's session has no idle time left.
    const closed = closeIdleGap(row);
    const saved = saveRow(closed);
    if (!saved.success) throw new Error(saved.errorMsg);
    stats.settledWindows += 1;
    if (onGrid) onGrid.windowClosed(characterID);
    // Item 87: the window is closed, so its flight goes home; the kill this
    // window consumed is cleared, a kill on a later window stays (C3).
    const minerFlight = flightMinerRef();
    if (flightsOn() && minerFlight) {
      try { minerFlight.clearKill(characterID, window.serial); } catch (error) { if (log) log.warn(`[PlayerCorpSim] ${characterID} kill clear failed: ${error.message}`); }
      try { minerFlight.endWindow(characterID, now()); } catch (error) { if (log) log.warn(`[PlayerCorpSim] ${characterID} flight home failed: ${error.message}`); }
    }
    scheduleAt(characterID, queueAtOf(closed));
    // The member reviews its ships once a window (dynamicCorp: its ship
    // order costs it nothing, so it runs with money flow off too).
    if (!holdOfRow(row) && !(member.movement && member.movement.kind)) {
      Promise.resolve(members.reviewShip(characterID)).catch(() => {});
    }
    return "settled";
  }

  // Ore whose market delivery waited for the daemon: retried with its key.
  async function flushOutbox(rowArg) {
    const remaining = [];
    for (const entry of rowArg.oreOutbox || []) {
      const delivered = await oreMarket.deliver(entry, entry.key);
      if (!delivered.success && delivered.errorMsg === "PLAYER_CORP_MARKET_UNAVAILABLE") remaining.push(entry);
    }
    const row = mergeForeignWrites({ ...rowArg, oreOutbox: remaining });
    const saved = saveRow(row);
    if (!saved.success) throw new Error(saved.errorMsg);
    return row;
  }

  // ---- lifecycle ----

  // Puts every active member on the queue: the one whole-table read. Members
  // overdue after downtime are due now and catch up over the first passes.
  function start() {
    stopped = false;
    const nowMs = now();
    let tracked = 0;
    let created = 0;
    let pendingWindows = 0;
    let offline = 0;
    for (const member of store.listMembers()) {
      if (member.state !== "active") {
        // A departed member whose paid buyback never stocked keeps its refund across a restart.
        const departedID = toPositiveInt(member.characterID, 0);
        if (owedBuybackOf(departedID)) { scheduleAt(departedID, nowMs); tracked += 1; }
        continue;
      }
      const characterID = toPositiveInt(member.characterID, 0);
      const admissionPoint = acceptedOpOf ? readAdmissionSimulation(characterID) : null;
      if (admissionPoint && (!admissionPoint.success || admissionPoint.isCurrent?.() !== true || !admissionPoint.found && !admissionMayCreate(member))) { scheduleAt(characterID, nowMs + RETRY_MS); tracked += 1; continue; }
      let row = admissionPoint ? admissionPoint.data : store.getSimulation(characterID);
      if (!row) {
        row = newRow(member, nowMs);
        if (!saveRow(row).success) continue;
        created += 1;
      }
      if (row.pending) pendingWindows += 1;
      row = closeIdleGap(row);
      const homeRecovery = recoverAcceptedHome(row, member);
      row = homeRecovery.row;
      scheduleAt(characterID, homeRecovery.retryAtMs ?? queueAtOf(row));
      tracked += 1;
      // members logged off by schedule sleep until they log on (a
      // member on an op or trip is held, not asleep; offlineSkips counts the
      // sleeps settleDue meets, so this only reports).
      if (scheduled() && !row.pending && !holdOfRow(row) && !schedule.stateAt(characterID, nowMs).online) offline += 1;
    }
    if (log && scheduled()) log.info(`[PlayerCorpSim] ${tracked - offline} of ${tracked} members online by schedule, ${offline} offline`);
    armTimer();
    const head = queue.peek();
    const overdue = head && head.dueAtMs <= nowMs;
    if (overdue) kick();
    return { success: true, data: { tracked, created, pendingWindows, ...(scheduled() ? { online: tracked - offline, offline } : {}), moneyFlow: moneyFlow() } };
  }

  function stop() {
    acceptedCutsPendingFence.clear();
    for (const [id, stamp] of admissionCutStamps) if (stamp.fence.isDurable() === true) admissionCutStamps.delete(id);
    stopped = true;
    if (timer) clearTimer(timer);
    timer = null;
    timerDueAtMs = Infinity;
    queue.clear();
    return pumping || Promise.resolve();
  }

  // ---- reading ----

  // Playtest-1 B (14 Dec): what the member is doing RIGHT NOW, read only, for the window's status line
  // (never a decision input): the saved window plan ({ activity, systemName, note }; a no-work plan keeps
  // the planner's own note) and the live flight ({ phase, systemName, inSeconds } from the flight's own
  // nextTransitionAtMs; inSeconds null when it has none). Null when there is nothing to read.
  function plannedViewOf(row) {
    const intent = intentOf(row);
    const planned = intent && intent.planned;
    if (!planned || typeof planned !== "object") return null;
    const systemID = toPositiveInt(planned.systemID, 0);
    return {
      activity: String(planned.activity || "none"),
      systemName: systemID ? systemName(systemID) : null,
      note: planned.note ? String(planned.note) : null,
    };
  }

  function flightViewOf(characterID, nowMs) {
    if (!flightsOn()) return null;
    let mover = null;
    try { mover = flightOf(characterID); } catch (_error) { mover = null; }
    if (!mover || !mover.phase) return null;
    const dueMs = Number(mover.nextTransitionAtMs) || 0;
    const systemID = toPositiveInt(mover.currentSystemID, 0);
    return {
      phase: String(mover.phase),
      // The journey's direction (outbound / arrived / returning), null with no journey: a docked or
      // homeward mover is not working a window.
      dir: mover.missionJourney && mover.missionJourney.status ? String(mover.missionJourney.status) : null,
      systemName: systemID ? systemName(systemID) : null,
      inSeconds: dueMs > 0 ? Math.max(0, Math.round((dueMs - nowMs) / 1000)) : null,
    };
  }

  function describeMemberWindow(characterID, nowMs = now()) {
    const row = store.getSimulation(toPositiveInt(characterID, 0));
    if (!row) return null;
    const last = row.lastWindow || null;
    const dueAtMs = dueAtOf(row);
    return {
      planned: plannedViewOf(row),
      flight: flightViewOf(toPositiveInt(characterID, 0), nowMs),
      nextWindowInSeconds: Number.isFinite(dueAtMs) ? Math.max(0, Math.round((dueAtMs - nowMs) / 1000)) : null,
      onOp: onOpOf(row),
      inProgress: row.pending ? { stage: row.pending.stage, activity: row.pending.activity } : null,
      lastWindow: last
        ? {
          activity: last.activity,
          note: last.note,
          systemID: last.systemID,
          systemName: last.systemID ? systemName(last.systemID) : null,
          // Where it worked (the corp window's "where my miners are" rows): the stored
          // kind/name when the row has them, else the kind the IDs tell; a row from
          // before this field shows "-" rather than a guessed name.
          beltID: last.beltID || null,
          siteID: last.siteID || null,
          siteKind: last.siteKind || (last.siteID ? "anomaly" : last.beltID ? "belt" : "none"),
          siteName: last.siteName || null,
          gross: last.gross,
          tax: last.tax,
          net: last.net,
          // The ore with the server's own type names (typeID and quantity stay as sent).
          ore: (Array.isArray(last.ore) ? last.ore : []).map((line) => {
            const typeID = toPositiveInt(line && line.typeID, 0);
            const quantity = toPositiveInt(line && line.quantity, 0);
            const name = typeName(typeID);
            return { typeID, quantity, ...(name ? { name: String(name) } : {}) };
          }),
          summary: last.summary || null,
          lost: last.lost === true,
          cutByOp: last.cutByOp || null,
          buyback: last.buyback || null,
          minutes: Math.round((last.windowEndMs - last.windowStartMs) / 60000),
          endedSecondsAgo: Math.max(0, Math.round((nowMs - last.windowEndMs) / 1000)),
        }
        : null,
      windowsSettled: Math.max(0, row.serial - 1),
      oreAwaitingMarket: (row.oreOutbox || []).length,
    };
  }

  // The simulation's half of the Treasury tab, over the given members.
  function describeQueue(characterIDs = [], nowMs = now()) {
    let next = Infinity;
    let inProgress = 0;
    let parkedOrRetrying = 0;
    for (const characterID of characterIDs) {
      const row = store.getSimulation(toPositiveInt(characterID, 0));
      if (!row) continue;
      next = Math.min(next, dueAtOf(row));
      if (row.pending) inProgress += 1;
      if (row.pending && Number(row.pending.windowEndMs) + RETRY_MS < nowMs) parkedOrRetrying += 1;
    }
    return {
      moneyFlow: moneyFlow(),
      members: characterIDs.length,
      inProgress,
      waiting: parkedOrRetrying,
      nextWindowInSeconds: Number.isFinite(next) ? Math.max(0, Math.round((next - nowMs) / 1000)) : null,
    };
  }

  function onOpOf(row) {
    const hold = holdOfRow(row);
    return hold && hold.kind === "op" && !hold.endedAtMs ? opIDOf(hold.ref) : null;
  }

  // The member's hold: { ref, kind, cutAtMs, endedAtMs? } or null.
  function holdOf(characterID) {
    const hold = holdOfRow(store.getSimulation(toPositiveInt(characterID, 0)));
    return hold ? { ...hold } : null;
  }

  // The op hold in its old shape { opID, cutAtMs, endedAtMs? }, or null.
  function opHold(characterID) {
    const hold = holdOf(characterID);
    if (!hold || hold.kind !== "op") return null;
    const { ref, kind: _kind, ...rest } = hold;
    return { opID: opIDOf(ref), ...rest };
  }

  return Object.freeze({
    readAdmissionCutAcknowledgement,
    beginHold,
    beginOp,
    finishAcceptedOpHold,
    readOpReleaseAcknowledgement,
    describeMemberWindow,
    describeQueue,
    endHold,
    endOp,
    holdOf,
    kick,
    markHullLost,
    opHold,
    moneyFlow,
    riskMultiplier,
    setMoneyFlow,
    setRiskMultiplier,
    start,
    stats: () => ({ ...stats, queued: queue.size }),
    stop,
    track,
    untrack,
  });
}

module.exports = {
  CAREER_ACTIVITY,
  INDUSTRY_SKILL_TYPE_IDS,
  MAX_CATCHUP_MS,
  MAX_SETTLEMENTS_PER_PASS,
  PARK_MS,
  RETRY_MS,
  STAGES,
  TAX_DIVISION,
  WINDOW_MIN_MS,
  WINDOW_SPREAD_MINUTES,
  createSimulation,
  windowKey,
  windowLengthMs,
};
