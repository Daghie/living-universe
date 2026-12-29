"use strict";

// The LU Corp window, through luFleetCore's LU Command (CONTRACT §10, P4).
//
// Core runs LU's luCommand service unchanged. Its ~40 corp RPC handlers read
// LU's `corp` dependency object, which this hands over exactly as LU's
// createDefaultLuCommandService builds it, pointing at this mod's copies of
// the playerCorporations modules. The getters are lazy: before the corp
// runtime has started they return null, which LU's handlers already treat as
// "corp features off".
//
// The window itself is LU's client/corpWindow.py, one of the files LU
// Command delivers at login (luCommand/server.js CLIENT_SOURCES).

const path = require("node:path");
const { game } = require("./runtimeAccess");

const { getActivePlanning, withPlans } = require("./planner/planningRuntime");
const { getActiveWorkQueue } = require("./jobs/workQueue");
const { getActiveMarketPage } = require("./market/marketPage");
const { getActiveMemberDetail } = require("./members/memberDetail");
const { getActiveMemberStats } = require("./stats/memberStats");
const { MAX_JUMPS: MAX_EXPLORE_JUMPS, MAX_SYSTEMS: MAX_EXPLORE_SYSTEMS } = require("./explore/exploreSettings");
const { MAX_RADIUS: MAX_CENTER_RADIUS, MAX_GUARDS: MAX_CENTER_GUARDS } = require("./centers/operationCenters");

const CORP_WINDOW_FILE = path.join(__dirname, "..", "luCommand", "client", "corpWindow.py");
const MIN_ROAM_SYSTEMS = 1;
const MAX_ROAM_SYSTEMS = require("./playerCorpCombatOps").MAX_ROUTE_SYSTEMS; // 15
const STOCKPILE_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set spare hulls.",
  PLAYER_CORP_STOCKPILE_SPARES_INVALID: "Spare hulls per step must be a whole number from 0 to 20.",
});
const COPY_GOAL_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set copy goals.",
  PLAYER_CORP_COPY_GOAL_INVALID: "A copy goal is a whole number of copies from 0 to 1000 (default 10). The cap is 10 copies per blueprint unless a higher goal is set, counted across the corp.",
  PLAYER_CORP_COPY_STATION_INVALID: "Copy goals are set at a research center of the corp.",
  PLAYER_CORP_COPY_TYPE_INVALID: "That blueprint cannot be copied.",
  PLAYER_CORP_COPY_GOALS_UNREADABLE: "The stored copy goals could not be read, so the change was not saved. Try again.",
  PLAYER_CORP_COPY_GOALS_OFF: "Copy goals are not running on this server.",
});
const PI_WEEKS_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set the PI surplus.",
  PLAYER_CORP_PI_WEEKS_INVALID: "PI surplus must be a whole number of weeks from 0 to 8.",
});
const DIVISION_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set hangar divisions.",
  PLAYER_CORP_DIVISIONS_INVALID: "A division is a number from 1 to 7 (the trade division may also be off).",
  PLAYER_CORP_DIVISIONS_NOT_SAVED: "The division layout could not be saved.",
  PLAYER_CORP_DIVISIONS_OFF: "Hangar divisions are not running on this server.",
});

const BLOCKED_NOTICE_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can switch blocked job mail.",
  PLAYER_CORP_BLOCKED_NOTICES_NOT_SAVED: "The choice could not be saved.",
  PLAYER_CORP_BLOCKED_NOTICES_OFF: "Blocked job mail is not running on this server.",
});

const WALLET_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can choose which wallet pays for what.",
  PLAYER_CORP_WALLETS_INVALID: "A wallet is Master or Division 2 to 7; the functions are job fees, wages, reprocessing tax, op payouts and tax income.",
  PLAYER_CORP_WALLETS_NOT_SAVED: "The wallet choice could not be saved.",
  PLAYER_CORP_WALLETS_OFF: "Wallet choice is not running on this server.",
});

const WAGE_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set the job wage.",
  PLAYER_CORP_WAGE_INVALID: "The wage must be a whole number of ISK, 0 to 100,000,000.",
  PLAYER_CORP_WAGE_NOT_SAVED: "The job wage could not be saved.",
  PLAYER_CORP_WAGE_OFF: "Job wages are not running on this server.",
});

const COMBAT_MISSION_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_CEO: "Only the CEO can change the combat mission settings.",
  PLAYER_CORP_NOT_FOUND: "That corporation was not found.",
  PLAYER_CORP_COMBAT_MISSIONS_OFF: "Combat missions are not running on this server.",
  PLAYER_CORP_COMBAT_MISSIONS_RANGE_INVALID: "The range is a whole number of jumps, 0 to 10.",
  PLAYER_CORP_COMBAT_MISSIONS_LEVEL_INVALID: "The top level is a whole number, 1 to 4.",
  PLAYER_CORP_COMBAT_MISSIONS_NOT_SAVED: "The combat mission settings could not be saved.",
});
const HAUL_ROUTE_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can choose the hauler routes.",
  PLAYER_CORP_HAUL_ROUTES_INVALID: "Hauler routes are Safer or Shorter.",
  PLAYER_CORP_HAUL_ROUTES_NOT_SAVED: "The hauler routes could not be saved.",
  PLAYER_CORP_HAUL_ROUTES_OFF: "Hauler routes are not running on this server.",
});
const HAUL_ROUTE_TEXT = Object.freeze({
  safer: "Safer: the high-sec way if there is one, else null-sec last and at most 10 extra jumps per low-sec system left out. Around systems the corp was just attacked in.",
  shorter: "Shorter: haulers take the fewest jumps, around systems the corp was just attacked in.",
});
const EXPLORE_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set the explorer range.",
  PLAYER_CORP_EXPLORE_JUMPS_INVALID: `The range must be a whole number of jumps, 0 to ${MAX_EXPLORE_JUMPS}.`,
  PLAYER_CORP_EXPLORE_SYSTEMS_INVALID: `The system cap must be a whole number from 1 to ${MAX_EXPLORE_SYSTEMS}.`,
  PLAYER_CORP_EXPLORE_NOT_SAVED: "The explorer range could not be saved.",
  PLAYER_CORP_EXPLORE_OFF: "Explorer settings are not running on this server.",
});

// Operation centers: SetCenter, SetSecurityFloor and RemoveCenter share it.
const CENTER_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can change operation centers.",
  PLAYER_CORP_CENTER_NO_OFFICE: "A center needs a corp office at that station. Rent one there in EVE first.",
  PLAYER_CORP_CENTER_HQ_STAYS: "The HQ is always a center; it cannot be decommissioned or removed.",
  PLAYER_CORP_CENTER_TRADE_NPC_ONLY: "Trade stays at NPC stations for now.",
  PLAYER_CORP_CENTER_ROLE_INVALID: "A role must be one of mining, combat, manufacturing, research, refining or trade.",
  PLAYER_CORP_CENTER_RADIUS_INVALID: `The radius must be a whole number of jumps, 0 to ${MAX_CENTER_RADIUS}.`,
  PLAYER_CORP_CENTER_GUARDS_INVALID: `Guards must be a whole number, 0 to ${MAX_CENTER_GUARDS}.`,
  PLAYER_CORP_FLOOR_CLASS_INVALID: "That is not a hull class the security floor applies to.",
  PLAYER_CORP_FLOOR_INVALID: "The floor must be a security from -1.0 to 1.0, in steps of 0.1.",
  PLAYER_CORP_CENTER_NOT_SAVED: "The operation centers could not be saved.",
  PLAYER_CORP_CENTERS_OFF: "Operation centers are not running on this server.",
  PLAYER_CORP_CENTER_UNKNOWN: "That station is not one of the corp's centers.",
  PLAYER_CORP_CENTER_MINIMUM_INVALID: "A minimum is a whole number, 0 to 999.",
  PLAYER_CORP_CENTER_DISTRIBUTION_INVALID: "Pilot distribution is Auto or Even.",
  PLAYER_CORP_PROPOSAL_UNKNOWN: "That proposal is gone.",
});

const ROLE_PHRASES = Object.freeze({
  mining: "a mining base", combat: "combat staging", manufacturing: "a manufacturing center",
  research: "a research center", refining: "a refining center", trade: "a trade hub",
});
const HULL_PLURALS = Object.freeze({
  frigate: "Frigates", destroyer: "Destroyers", cruiser: "Cruisers", battlecruiser: "Battlecruisers", battleship: "Battleships",
  mining_frigate: "Mining frigates", barge: "Barges", exhumer: "Exhumers", industrial_command: "Industrial command ships",
});

const FLOOR_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set the wallet floor.",
  PLAYER_CORP_FLOOR_INVALID: "The floor must be a whole number of ISK, 0 to 9,007,199,254,740,991.",
  PLAYER_CORP_FLOOR_NOT_SAVED: "The wallet floor could not be saved.",
  PLAYER_CORP_FLOOR_OFF: "Surplus sales are not running on this server.",
});

const RESERVE_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set the stock kept back.",
  PLAYER_CORP_RESERVE_INVALID: "The share kept back must be a whole number from 0 to 100.",
  PLAYER_CORP_RESERVE_NOT_SAVED: "The stock kept back could not be saved.",
  PLAYER_CORP_RESERVE_OFF: "Surplus sales are not running on this server.",
});

const STANCE_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can set the market stance.",
  PLAYER_CORP_STANCE_INVALID: "The stance must be Cautious, Steady or Aggressive.",
  PLAYER_CORP_STANCE_NOT_SAVED: "The market stance could not be saved.",
  PLAYER_CORP_STANCE_OFF: "Corp selling is not running on this server.",
});

// What each stance does, as the Settings row's reply says it (lib/market/stance).
const STANCE_WORDS = Object.freeze({
  cautious: "Cautious: sells only 5% above the higher of cost and the 30-day low, aims at 75% of the corp's costs, sale runs fly at most 5 jumps.",
  steady: "Steady: sells down to the higher of cost and the 30-day low, aims at the corp's costs, sale runs fly at most 10 jumps.",
  aggressive: "Aggressive: aims at 150% of the corp's costs, sale runs fly at most 15 jumps; below the wallet floor sale goods sell down to cost.",
});

const FUND_ERRORS = Object.freeze({
  PLAYER_CORP_NOT_FOUND: "No player corporation.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can pick the blueprint fund's division.",
  PLAYER_CORP_FUND_DIVISION_INVALID: "The blueprint fund uses a wallet division from 1 to 7 (1 is the master wallet: nothing is set aside).",
  PLAYER_CORP_FUND_BUSY: "The fund is moving ISK right now; try again in a moment.",
  PLAYER_CORP_FUND_NOT_SAVED: "The blueprint fund's division could not be saved.",
  PLAYER_CORP_FUND_OFF: "The blueprint fund is not running on this server.",
});

const OPS_OFF = { ok: false, message: "Operations are not running on this server." };

// The emergency draft's own words (design §3a A4); roles are fleet roles.
const EMERGENCY_ERRORS = Object.freeze({
  PLAYER_CORP_OP_EMERGENCY_OFF: "Corp flights are not running on this server.",
  PLAYER_CORP_OP_EMERGENCY_TAKEN: "An emergency draft is already issued for this op; it ends with the op.",
  PLAYER_CORP_OP_EMERGENCY_STATUS: "An emergency draft is issued to a called op (rallying or running).",
  PLAYER_CORP_OP_EMERGENCY_ROLE_INVALID: "Emergency draft roles are miner, hauler, dps, logi, tackle or scout.",
  PLAYER_CORP_OP_EMERGENCY_NO_RALLY: "The op has no rally station to send the fleet to.",
  PLAYER_CORP_OP_EMERGENCY_EMPTY: "Nobody on the op matches that emergency draft.",
  PLAYER_CORP_OP_NOT_FOUND: "No such op.",
  PLAYER_CORP_OP_WRITE_FAILED: "The op could not be saved; try again.",
  PLAYER_CORP_CEO_REQUIRED: "Only the CEO can issue an emergency draft.",
  PLAYER_CORP_REQUIRED: "A player corporation is required.",
  PLAYER_CORP_NOT_CEO: "Only the CEO can issue an emergency draft.",
});

// Runs one ops call for the window and words its refusal as the chat command
// does (OP_ERRORS), so the window and /corpmember op cannot drift.
function runOpsCall(opErrors, fallback, call) {
  const ops = require("./playerCorpMemberCommand").getActiveOps();
  if (!ops) return OPS_OFF;
  const result = call(ops);
  if (!result || result.success !== true) {
    return { ok: false, message: opErrors[result && result.errorMsg] || fallback };
  }
  return { ok: true, result };
}

// What the window's pickers for a drafted fleet op list: the targets its
// staging system offers (ops.targetsIn, the list `op create fleet ... site`
// validates against). Added to ops.describe, so it rides the window's poll.
function withTargetOptions(ops) {
  if (!ops || typeof ops.describe !== "function" || typeof ops.targetsIn !== "function") return ops;
  return {
    ...ops,
    describe(request) {
      const described = ops.describe(request);
      if (!described || !described.success || !described.data || !Array.isArray(described.data.ops)) return described;
      for (const op of described.data.ops) {
        if (op.type !== "fleet" || (op.status !== "draft" && op.status !== "scheduled")) continue;
        try {
          op.targetOptions = ops.targetsIn(op.staging.solarSystemID, described.data.corporationID);
        } catch (_) {
          op.targetOptions = [];
        }
      }
      return described;
    },
  };
}

function buildCorpDependencies() {
  const memberCommand = require("./playerCorpMemberCommand");
  const recruitCommand = require("./playerCorpRecruitCommand");
  const programsCommand = require("./playerCorpProgramsCommand");
  const opsCommand = require("./playerCorpOpsCommand");
  return {
    // describeCorporation's data also carries `plans` (lib/planner/planningRuntime)
    // once the planner runs; LU's GetCorp handler spreads it into the window.
    getService: () => withPlans(memberCommand.getActiveService(), getActivePlanning()),
    getRecruitment: () => memberCommand.getActiveRecruitment(),
    recruitErrors: recruitCommand.RECRUIT_ERRORS,
    describeAcceptance: recruitCommand.describeAcceptance,
    getSimulation: () => memberCommand.getActiveSimulation(),
    describeTreasury: (request) => {
      const treasury = memberCommand.describeTreasury(request);
      if (!treasury) return treasury;
      return { ...treasury, automaticSpendingReserve: game("corpWalletState").getCorporationSpendingReserve?.(request.corporationID) };
    },
    getPrograms: () => memberCommand.getActivePrograms(),
    programErrors: programsCommand.PROGRAM_ERRORS,
    describeClaim: programsCommand.describeClaim,
    getOps: () => withTargetOptions(memberCommand.getActiveOps()),
    opErrors: opsCommand.OP_ERRORS,
    // luFleetCore's generic CorpCall handler: method -> ({characterID, corporationID, payload}).
    calls: {
      SetAutomaticSpendingReserve: async ({ characterID, corporationID, payload }) => {
        const corporation = game("corporationState").getCorporationRecord(corporationID);
        if (!corporation || corporation.isNPC !== false || corporation.deleted) {
          return { ok: false, message: "No player corporation." };
        }
        if (Number(corporation.ceoID) !== characterID) {
          return { ok: false, message: "Only the CEO can set the fleet spending reserve." };
        }
        const result = await game("corpWalletState").setCorporationSpendingReserve?.(corporationID, characterID, payload?.amount);
        if (!result?.success) {
          const message = result?.errorMsg === "CORPORATION_RESERVE_INVALID"
            ? "Enter a whole number of ISK from 0 to 10,000,000,000,000."
            : "The fleet spending reserve was not confirmed. Check its current value before retrying.";
          return { ok: false, message };
        }
        const amount = result.data.amount;
        return { ok: true, message: amount === 0 ? "Fleet spending reserve off."
          : `Fleet spending reserve: ${amount.toLocaleString("en-US")} ISK.` };
      },
      // payload.opID and payload.siteID (a combat site or signature) or payload.kind
      // (rat_site, hostile_site, hold): a drafted fleet op's target. Same function
      // as the target of `op create fleet`.
      SetOpTarget: ({ characterID, corporationID, payload }) => {
        const wanted = payload && payload.siteID ? { siteID: String(payload.siteID) } : { kind: String(payload && payload.kind || "") };
        const made = runOpsCall(opsCommand.OP_ERRORS, "Target unchanged.", (ops) => ops.setTarget({
          corporationID, requestedByCharacterID: characterID, opID: String(payload && payload.opID || ""), target: wanted,
        }));
        if (!made.ok) return made;
        const target = made.result.data.op.target;
        return { ok: true, message: `${made.result.data.op.name}: ${target.name}.` };
      },
      // payload.opID and payload.length: a drafted roam's number of systems, 1 to 15.
      SetOpRoamLength: ({ characterID, corporationID, payload }) => {
        const length = Math.trunc(Number(payload && payload.length));
        if (!(length >= MIN_ROAM_SYSTEMS && length <= MAX_ROAM_SYSTEMS)) {
          return { ok: false, message: `A roam is ${MIN_ROAM_SYSTEMS} to ${MAX_ROAM_SYSTEMS} systems.` };
        }
        const made = runOpsCall(opsCommand.OP_ERRORS, "Route unchanged.", (ops) => ops.setRoamLength({
          corporationID, requestedByCharacterID: characterID, opID: String(payload && payload.opID || ""), roamLength: length,
        }));
        if (!made.ok) return made;
        const route = made.result.data.op.route;
        return { ok: true, message: `${made.result.data.op.name}: route of ${route.systemIDs.length} system${route.systemIDs.length === 1 ? "" : "s"}.` };
      },
      // payload.opID, payload.characterID, payload.role (miner, hauler, dps, logi, tackle,
      // scout): a member's fleet role on one op. Same function as `op role`.
      SetOpRole: ({ characterID, corporationID, payload }) => {
        const role = String(payload && payload.role || "").toLowerCase();
        const made = runOpsCall(opsCommand.OP_ERRORS, "Role unchanged.", (ops) => ops.setFleetRole({
          corporationID,
          requestedByCharacterID: characterID,
          opID: String(payload && payload.opID || ""),
          characterID: payload && payload.characterID,
          fleetRole: role,
        }));
        return made.ok ? { ok: true, message: `Fleet role set to ${role}.` } : made;
      },
      // payload.opID and payload.minutes: a hold op's time limit, in minutes of running
      // time. Same function as `/corpmember op limit`; the server checks the range.
      SetOpHoldLimit: ({ characterID, corporationID, payload }) => {
        const made = runOpsCall(opsCommand.OP_ERRORS, "Time limit unchanged.", (ops) => ops.setLimit({
          corporationID,
          requestedByCharacterID: characterID,
          opID: String(payload && payload.opID || ""),
          minutes: Number(payload && payload.minutes),
        }));
        return made.ok ? { ok: true, message: `${made.result.data.op.name}: time limit ${made.result.data.op.limitMinutes} min.` } : made;
      },
      // payload.opID and payload.on (boolean): whether a fleet op's or roam's
      // hulls warp out when about to die (luFleetCore pilot brain escape). Same
      // function as `/corpmember op escape`; the server checks CEO, op and that
      // escape is offered at all.
      SetOpEscape: ({ characterID, corporationID, payload }) => {
        const on = payload && payload.on;
        if (typeof on !== "boolean") return { ok: false, message: opsCommand.OP_ERRORS.PLAYER_CORP_OP_ESCAPE_INVALID };
        const made = runOpsCall(opsCommand.OP_ERRORS, "Escape unchanged.", (ops) => ops.setEscape({
          corporationID,
          requestedByCharacterID: characterID,
          opID: String(payload && payload.opID || ""),
          on,
        }));
        if (!made.ok) return made;
        return { ok: true, message: `${made.result.data.op.name}: hulls ${on ? "warp out when about to die" : "fight to the end"}.` };
      },
      // payload.opID and payload.roles ([] = the whole fleet, else fleet roles):
      // the CEO's ONE emergency draft of a called op (design §3a A4). Holds cut
      // now, every drafted flight retargets to the rally, a hauler's cargo is
      // parked at the rally station (§5). It cannot be undone except by op end.
      EmergencyDraftOp: ({ characterID, corporationID, payload }) => {
        const made = runOpsCall(EMERGENCY_ERRORS, "Emergency draft refused.", (ops) => {
          if (typeof ops.emergencyDraft !== "function") return { success: false, errorMsg: "PLAYER_CORP_OP_EMERGENCY_OFF" };
          return ops.emergencyDraft({
            corporationID,
            requestedByCharacterID: characterID,
            opID: String(payload && payload.opID || ""),
            roles: Array.isArray(payload && payload.roles) ? payload.roles : [],
          });
        });
        if (!made.ok) return made;
        const drafted = (made.result.data && made.result.data.drafted) || [];
        return { ok: true, message: `Emergency draft: ${drafted.length} pilot(s) heading to the rally.` };
      },
      // Read: the whole job board for the Jobs tab, grouped by purpose and paged.
      // payload { status: all|ready|waiting|taken, offset, limit } -> { ok, data: { counts, groups, total, offset, limit } }.
      GetJobBoard: ({ corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning || typeof planning.describeJobBoard !== "function") {
          return { ok: false, message: "Corp planning is not running on this server." };
        }
        const data = planning.describeJobBoard(corporationID, {
          status: payload && payload.status, offset: payload && payload.offset, limit: payload && payload.limit,
        });
        if (!data) return { ok: false, message: "The job board is not built yet: it is made with the next plan refresh." };
        return { ok: true, data };
      },
      // Read: one page of the corp work queue for the Work Queue page (lib/jobs/workQueue page()).
      // payload { filter: open|assigned|blocked|all, type?, offset, limit (default 25, max 50) }
      // -> { ok, data: { counts: { byState, byType }, chips, rows, total, offset, limit, medians, medianWords, rule } }.
      GetWorkQueue: ({ corporationID, payload }) => {
        const queue = getActiveWorkQueue();
        if (!queue) return { ok: false, message: "The work queue is not running on this server." };
        const request = payload || {};
        return { ok: true, data: queue.page(corporationID, {
          filter: request.filter, type: request.type, offset: request.offset, limit: request.limit,
        }) };
      },
      // Read: the Money > Market page (lib/market/marketPage describe()), no payload
      // -> { ok, data: { kpis, cards } }.
      GetMarketPage: ({ corporationID }) => {
        const page = getActiveMarketPage();
        if (!page) return { ok: false, message: "Corp selling is not running on this server." };
        return { ok: true, data: page.describe(corporationID) };
      },
      // Read: one member's corp fits (Fits & ships tab) and history (Summary, Work, History).
      // payload { characterID, all, fits: false to skip them, stats: { range: 7|30|"all", offset, kinds } }
      // -> { ok, data: { fits, all, stats } } (lib/members/memberDetail, lib/stats/memberStats).
      GetMemberDetail: ({ corporationID, payload }) => {
        const detail = getActiveMemberDetail();
        if (!detail) return { ok: false, message: "Member detail is not running on this server." };
        const request = payload || {};
        const data = detail.describe(corporationID, request.characterID, { all: Boolean(request.all), fits: request.fits !== false });
        if (!data) return { ok: false, message: "That member is not in your corporation." };
        if (request.stats && typeof request.stats === "object") {
          const stats = getActiveMemberStats();
          const kinds = Array.isArray(request.stats.kinds) ? request.stats.kinds.map(String) : null;
          data.stats = stats ? stats.describe(corporationID, request.characterID, {
            range: request.stats.range === "all" ? "all" : Number(request.stats.range) || 7,
            offset: request.stats.offset, limit: 30, kinds,
          }) : null;
        }
        return { ok: true, data };
      },
      // Read: the Copying tab's rows (blueprint originals in the research
      // centers, copies held and coming, the goal and its state), no payload
      // -> { ok, data: { cap, hint, centers: [{ stationID, title, name, rows }] } }.
      GetCopyGoals: ({ corporationID }) => {
        const planning = getActivePlanning();
        if (!planning || typeof planning.describeCopyGoals !== "function") {
          return { ok: false, message: COPY_GOAL_ERRORS.PLAYER_CORP_COPY_GOALS_OFF };
        }
        const data = planning.describeCopyGoals(corporationID);
        if (!data) return { ok: false, message: "The copying tab is not built yet: it is made with the next plan refresh." };
        return { ok: true, data };
      },
      // payload { stationID, blueprintTypeID, goal }: the CEO's copies to keep
      // of one blueprint type at one research center (0 keeps none beyond
      // what the builds need).
      SetCopyGoal: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning || typeof planning.setCopyGoal !== "function") {
          return { ok: false, message: COPY_GOAL_ERRORS.PLAYER_CORP_COPY_GOALS_OFF };
        }
        const result = planning.setCopyGoal({
          characterID, corporationID,
          stationID: payload && payload.stationID,
          blueprintTypeID: payload && payload.blueprintTypeID,
          goal: payload && payload.goal,
        });
        if (!result || result.success !== true) {
          return { ok: false, code: result && result.errorMsg, message: COPY_GOAL_ERRORS[result && result.errorMsg] || "Copy goal unchanged." };
        }
        const goal = result.data.goal;
        return {
          ok: true,
          message: goal > 0 ? `Copy goal saved: ${goal} cop${goal === 1 ? "y" : "ies"}.` : "Copying to a goal is off for that blueprint at that center.",
        };
      },
      SetStockpileSpares: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setStockpileSpares({ characterID, corporationID, spares: payload && payload.spares });
        if (!result || result.success !== true) {
          return { ok: false, message: STOCKPILE_ERRORS[result && result.errorMsg] || "Spare hulls unchanged." };
        }
        return { ok: true, message: `Spare hulls per step: ${result.data.spares}.` };
      },
      // Weeks of PI output the corp keeps on hand (PI phase 3).
      SetPiSurplusWeeks: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setPiSurplusWeeks({ characterID, corporationID, weeks: payload && payload.weeks });
        if (!result || result.success !== true) {
          return { ok: false, message: PI_WEEKS_ERRORS[result && result.errorMsg] || "PI surplus unchanged." };
        }
        return { ok: true, message: `PI surplus: ${result.data.weeks} ${result.data.weeks === 1 ? "week" : "weeks"}.` };
      },
      // payload.layout: { industry, blueprints, assets, consumables, trade } -> division 1-7 (trade 0: off).
      SetDivisionLayout: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setDivisionLayout({ characterID, corporationID, layout: payload && payload.layout });
        if (!result || result.success !== true) {
          return { ok: false, message: DIVISION_ERRORS[result && result.errorMsg] || "Hangar divisions unchanged." };
        }
        const layout = result.data.layout;
        return {
          ok: true,
          message: `Divisions: Industry ${layout.industry}, Blueprints ${layout.blueprints}, Assets ${layout.assets}, Consumables ${layout.consumables}, Trade goods ${layout.trade ? layout.trade : "off"}.`,
        };
      },
      // payload.layout: { jobFees, wages, reprocessTax, opPayouts, taxIncome } -> wallet 1-7 or account key 1000-1006 (1 = Master).
      SetWalletLayout: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setWalletLayout({ characterID, corporationID, layout: payload && payload.layout });
        if (!result || result.success !== true) {
          return { ok: false, message: WALLET_ERRORS[result && result.errorMsg] || "Wallet choice unchanged." };
        }
        return { ok: true, message: "Wallet choice saved.", warnings: result.data.warnings };
      },
      // payload.on: tell the CEO by mail when corp jobs are blocked for want of ISK in a wallet or of a material.
      SetBlockedNotices: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setBlockedNotices({ characterID, corporationID, on: payload && payload.on });
        if (!result || result.success !== true) {
          return { ok: false, message: BLOCKED_NOTICE_ERRORS[result && result.errorMsg] || "Blocked job notices unchanged." };
        }
        return { ok: true, message: result.data.on ? "The CEO is mailed when corp jobs are blocked." : "No mail when corp jobs are blocked." };
      },
      // A player of the corp logged in: one summary of the jobs blocked now (the CEO's mail).
      BlockedNoticesLogin: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning || typeof planning.blockedNoticesLogin !== "function") return { ok: false, sent: 0 };
        return { ok: true, ...planning.blockedNoticesLogin(corporationID, payload && payload.sessionKey, characterID) };
      },
      // payload.floor: master wallet ISK below which surplus is sold, 0 for off.
      SetWalletFloor: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setWalletFloor({ characterID, corporationID, floor: payload && payload.floor });
        if (!result || result.success !== true) {
          return { ok: false, message: FLOOR_ERRORS[result && result.errorMsg] || "Wallet floor unchanged." };
        }
        const floor = result.data.floor;
        return { ok: true, message: floor > 0 ? `Below ${floor.toLocaleString("en-US")} ISK the corp sells surplus ore and minerals.` : "The corp sells no surplus." };
      },
      // payload.division: the wallet division (1-7; 1 = the master wallet) the blueprint fund uses.
      SetBlueprintFundDivision: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setBlueprintFundDivision({ characterID, corporationID, division: payload && payload.division });
        if (!result || result.success !== true) {
          return { ok: false, message: FUND_ERRORS[result && result.errorMsg] || "Blueprint fund unchanged." };
        }
        if (result.data.division === 1) return { ok: true, message: "The blueprint fund now uses the master wallet: nothing is set aside, and ISK the fund set aside before goes back to it." };
        return { ok: true, message: `The blueprint fund now uses wallet division ${result.data.division}. ISK already in the old division stays there.` };
      },
      // payload.percent: the share of each ore, mineral and gas stack never sold, 0 to 100.
      SetStockReserve: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setStockReserve({ characterID, corporationID, percent: payload && payload.percent });
        if (!result || result.success !== true) {
          return { ok: false, message: RESERVE_ERRORS[result && result.errorMsg] || "Stock kept back unchanged." };
        }
        const percent = result.data.percent;
        return { ok: true, message: percent > 0 ? `The corp keeps ${percent}% of each ore, mineral and gas stack (minerals: at least 7 days of use) when it sells.` : "The corp keeps nothing back beyond what the plans need." };
      },
      // payload.stance: cautious, steady or aggressive (corp selling v2, V-9).
      SetMarketStance: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning || typeof planning.setMarketStance !== "function") return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setMarketStance({ characterID, corporationID, stance: payload && payload.stance });
        if (!result || result.success !== true) {
          return { ok: false, message: STANCE_ERRORS[result && result.errorMsg] || "Market stance unchanged." };
        }
        return { ok: true, message: STANCE_WORDS[result.data.stance] || "Market stance set." };
      },
      // payload.jumps and/or payload.maxSystems. Step 5: explorers scan their
      // base's area, so jumps is accepted for old clients but ignored.
      SetExploreRange: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setExploreSettings({
          characterID, corporationID, jumps: payload && payload.jumps, maxSystems: payload && payload.maxSystems,
        });
        if (!result || result.success !== true) {
          return { ok: false, message: EXPLORE_ERRORS[result && result.errorMsg] || "Explorer range unchanged." };
        }
        return { ok: true, message: `Explorers scan their base's radius, at most ${result.data.maxSystems} systems.` };
      },
      // payload.rangeJumps and/or payload.maxLevel: the CEO's combat mission range and top level (b34, owner order 46).
      SetCombatMissions: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning || typeof planning.setCombatMissionSettings !== "function") return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setCombatMissionSettings({
          characterID, corporationID, rangeJumps: payload && payload.rangeJumps, maxLevel: payload && payload.maxLevel,
        });
        if (!result || result.success !== true) {
          return { ok: false, message: COMBAT_MISSION_ERRORS[result && result.errorMsg] || "Combat mission settings unchanged." };
        }
        return { ok: true, message: `Combat pilots look for Security agents up to ${result.data.rangeJumps} jump${result.data.rangeJumps === 1 ? "" : "s"} out, at level ${result.data.maxLevel} at most.` };
      },
      // payload.style: "safer" or "shorter", how the corp's haulers fly (C97, playerCorpHaulRoutes).
      SetHaulRoutes: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning || typeof planning.setHaulRoutes !== "function") return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setHaulRoutes({ characterID, corporationID, style: payload && payload.style });
        if (!result || result.success !== true) {
          return { ok: false, message: HAUL_ROUTE_ERRORS[result && result.errorMsg] || "Hauler routes unchanged." };
        }
        return { ok: true, message: HAUL_ROUTE_TEXT[result.data.style] };
      },
      // payload.stationID (0 = HQ) and any of roles (list), radius, guards,
      // decommissioned: one operation center. The station needs a corp office.
      SetCenter: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const input = payload || {};
        const result = planning.setCenter({
          characterID, corporationID, stationID: input.stationID, roles: input.roles, radius: input.radius,
          guards: input.guards, decommissioned: input.decommissioned,
        });
        if (!result || result.success !== true) {
          return { ok: false, message: CENTER_ERRORS[result && result.errorMsg] || "Operation center unchanged." };
        }
        const center = result.data;
        if (center.decommissioned) return { ok: true, message: `${center.stationName} is decommissioned.` };
        const phrases = center.roles.map((role) => ROLE_PHRASES[role] || role);
        const what = phrases.length > 1 ? `${phrases.slice(0, -1).join(", ")} and ${phrases[phrases.length - 1]}` : (phrases[0] || "no role yet");
        return { ok: true, message: `${center.stationName} is now ${what}, ${center.radius} jump${center.radius === 1 ? "" : "s"} out.` };
      },
      // payload.kind ("combat" or "mining"), payload.hullClass, payload.floor: the
      // lowest shown security that hull class works in.
      SetSecurityFloor: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const input = payload || {};
        const result = planning.setSecurityFloor({
          characterID, corporationID, kind: input.kind, hullClass: input.hullClass, floor: input.floor,
        });
        if (!result || result.success !== true) {
          return { ok: false, message: CENTER_ERRORS[result && result.errorMsg] || "Security floor unchanged." };
        }
        const verb = result.data.kind === "mining" ? "mine" : "rat";
        return { ok: true, message: `${HULL_PLURALS[result.data.hullClass] || result.data.hullClass} ${verb} in systems of ${result.data.floor.toFixed(1)} and above.` };
      },
      // payload.id: dismisses one proposal of the Centers page for good.
      DismissProposal: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.dismissProposal({ characterID, corporationID, id: payload && payload.id });
        if (!result || result.success !== true) {
          return { ok: false, message: CENTER_ERRORS[result && result.errorMsg] || "Proposal unchanged." };
        }
        return { ok: true, message: "Dismissed. It will not be proposed again." };
      },
      // payload.mode ("auto"|"even") and/or { stationID (0 = HQ), role,
      // minimum }: the pilot distribution (Q1-Q8).
      SetCenterDistribution: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning || typeof planning.setCenterDistribution !== "function") return { ok: false, message: "Corp planning is not running on this server." };
        const input = payload || {};
        const result = planning.setCenterDistribution({
          characterID, corporationID, mode: input.mode, stationID: input.stationID, role: input.role, minimum: input.minimum,
        });
        if (!result || result.success !== true) {
          return { ok: false, message: CENTER_ERRORS[result && result.errorMsg] || "Pilot distribution unchanged." };
        }
        if (result.data && result.data.field) {
          const { stationName, role, minimum } = result.data.field;
          return { ok: true, message: minimum > 0
            ? `The ${role} minimum at ${stationName}: ${minimum}.`
            : `The ${role} minimum at ${stationName} is cleared.` };
        }
        return { ok: true, message: result.data && result.data.mode === "even"
          ? "Pilots split evenly over every base with the role."
          : "Each pilot takes the lowest-security base its hull survives in." };
      },
      // payload.stationID: drops a center (not the HQ).
      RemoveCenter: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.removeCenter({ characterID, corporationID, stationID: payload && payload.stationID });
        if (!result || result.success !== true) {
          return { ok: false, message: CENTER_ERRORS[result && result.errorMsg] || "Operation center unchanged." };
        }
        return { ok: true, message: "The operation center is removed." };
      },
      // payload.perJob: ISK per finished corp job, 0 for none.
      SetJobWage: ({ characterID, corporationID, payload }) => {
        const planning = getActivePlanning();
        if (!planning) return { ok: false, message: "Corp planning is not running on this server." };
        const result = planning.setJobWage({ characterID, corporationID, perJob: payload && payload.perJob });
        if (!result || result.success !== true) {
          return { ok: false, message: WAGE_ERRORS[result && result.errorMsg] || "Job wage unchanged." };
        }
        const perJob = result.data.perJob;
        return { ok: true, message: perJob > 0 ? `Members earn ${perJob.toLocaleString("en-US")} ISK per corp job, before corp tax.` : "No wage is paid for corp jobs." };
      },
    },
  };
}

module.exports = { CORP_WINDOW_FILE, buildCorpDependencies };
