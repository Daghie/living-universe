"use strict";

// /corpmember: a dev command that seeds synthetic members into the issuing
// character's player corporation, lists them with their training, and changes
// a member's career role.

const {
  CAREER_ROLES,
  MEMBER_TIERS,
} = require("./playerCorpMemberService");
const { executeRecruitCommand } = require("./playerCorpRecruitCommand");
const { PROGRAM_SUBCOMMANDS, executeProgramsCommand } = require("./playerCorpProgramsCommand");
const { executeOpsCommand } = require("./playerCorpOpsCommand");

const USAGE =
  `Usage: /corpmember add <${CAREER_ROLES.join("|")}> [${MEMBER_TIERS.join("|")}] | ` +
  `/corpmember role <characterID> <${CAREER_ROLES.join("|")}> | /corpmember list | ` +
  "/corpmember pay <characterID> <isk> | /corpmember ship <characterID> | /corpmember lose <characterID> | " +
  "/corpmember recruit (see /corpmember recruit help) | /corpmember treasury | /corpmember tax <percent> | " +
  "/corpmember sim [money on|off|default] | /corpmember sim risk <multiplier>|default | " +
  "/corpmember programs|buyback|srp|claim|fund (see /corpmember programs help) | " +
  "/corpmember op (see /corpmember op help)";

const ROLE_ERRORS = Object.freeze({
  PLAYER_CORP_CEO_REQUIRED: "Only the CEO can change a member's career.",
  PLAYER_CORP_MEMBER_NOT_FOUND: "No such NPC member in your corporation.",
  PLAYER_CORP_REQUIRED: "Join or found a player corporation first.",
});

// Refusals from the home station and ship work, in words.
const SHIP_ERRORS = Object.freeze({
  PLAYER_CORP_MEMBER_NOT_FOUND: "No such NPC member in your corporation.",
  PLAYER_CORP_REQUIRED: "Join or found a player corporation first.",
  PLAYER_CORP_HOME_REQUIRED: "Your corporation has no HQ station.",
  PLAYER_CORP_OFFICE_REQUIRED: "Rent an office at your HQ station first: members keep their ships in the corp hangar there.",
  PLAYER_CORP_MEMBER_NOT_HOME: "That member is not docked at home.",
  PLAYER_CORP_MEMBER_PODDED: "That member is already in a pod on the way home.",
  PLAYER_CORP_MEMBER_NO_SHIP: "That member has no ship to lose.",
  PLAYER_CORP_SHIP_REVIEW_IN_FLIGHT: "That member is already looking at its ships.",
  PLAYER_CORP_KIT_NOT_TAKEN: "That member could not take its ship from the corp hangar.",
  PLAYER_CORP_WALLET_INSUFFICIENT: "That member's wallet cannot cover it.",
});

function shipError(result, fallback) {
  const errorMsg = result && result.errorMsg || "UNKNOWN";
  return { success: false, message: SHIP_ERRORS[errorMsg] || `${fallback}: ${errorMsg}` };
}

function isk(value) {
  return `${Math.round(Number(value) || 0).toLocaleString("en-US")} ISK`;
}

let activeService = null;
let activeRecruitment = null;

function setActiveService(service) {
  activeService = service || null;
}

function getActiveService() {
  return activeService;
}

function setActiveRecruitment(recruitment) {
  activeRecruitment = recruitment || null;
}

function getActiveRecruitment() {
  return activeRecruitment;
}

// The corp's ore buyback and SRP, and the dev grant into a corp division:
// { fundCorporation(corporationID, accountKey, amount, characterID) }.
let activePrograms = null;
let activeProgramsExtras = {};

function setActivePrograms(programs, extras = {}) {
  activePrograms = programs || null;
  activeProgramsExtras = programs ? extras : {};
}

function getActivePrograms() {
  return activePrograms;
}

// The corp's operations, and the squads adapter that flies them on grid.
let activeOps = null;
let activeOpsExtras = {};

function setActiveOps(ops, extras = {}) {
  activeOps = ops || null;
  activeOpsExtras = ops ? extras : {};
}

function getActiveOps() {
  return activeOps;
}

function getActiveOpSquads() {
  return activeOpsExtras.squads || null;
}

// The background simulation, and what the Treasury tab reads beside it:
// { treasury, corpWalletDivisions(corporationID) }.
let activeSimulation = null;
let activeTreasury = null;

function setActiveSimulation(simulation, extras = {}) {
  activeSimulation = simulation || null;
  activeTreasury = simulation ? extras : null;
}

function getActiveSimulation() {
  return activeSimulation;
}

// The Treasury tab: tax income by member, activity and hour, the corp's
// wallet divisions, and the window queue for these members.
function describeTreasury(request = {}) {
  if (!activeSimulation || !activeTreasury || !activeTreasury.treasury) return null;
  const corporationID = Math.trunc(Number(request.corporationID) || 0);
  if (!corporationID) return null;
  const nowMs = Date.now();
  const divisions = typeof activeTreasury.corpWalletDivisions === "function"
    ? activeTreasury.corpWalletDivisions(corporationID).map((division, index) => ({
      key: division.key,
      number: index + 1,
      name: index === 0 ? "Master Wallet" : `Division ${index + 1}`,
      balance: Number(division.balance) || 0,
    }))
    : [];
  return {
    ...activeTreasury.treasury.describe(corporationID, nowMs),
    taxRate: Number(request.taxRate) || 0,
    divisions,
    divisionTotal: divisions.reduce((sum, division) => sum + division.balance, 0),
    simulation: activeSimulation.describeQueue(request.characterIDs || [], nowMs),
  };
}

function executeSimCommand(session, args) {
  const simulation = activeSimulation;
  if (!simulation) return { success: false, message: "The background simulation is not running on this server." };
  if (args[0] === "money") {
    const word = String(args[1] || "").toLowerCase();
    const on = word === "on" ? true : word === "off" ? false : word === "default" ? null : undefined;
    if (on === undefined) return { success: false, message: "Usage: /corpmember sim money on|off|default" };
    const result = simulation.setMoneyFlow(on, resolveCharacterID(session));
    if (!result.success) return { success: false, message: `Not changed: ${result.errorMsg}` };
    return {
      success: true,
      message: `Member money flow is ${result.data.enabled ? "on" : "OFF"} (${result.data.source === "override" ? "override, kept across restarts" : "from playerCorpMoneyFlowEnabled"}).`,
    };
  }
  if (args[0] === "risk") {
    // Dev only: scales idle ratting and exploration loss chances, for seeing
    // a loss without waiting days for one.
    const word = String(args[1] || "").toLowerCase();
    const value = word === "default" ? null : Number(word);
    if (word === "" || (value !== null && !(Number.isFinite(value) && value >= 0))) {
      return { success: false, message: "Usage: /corpmember sim risk <multiplier 0 or more>|default" };
    }
    const result = simulation.setRiskMultiplier(value);
    if (!result.success) return { success: false, message: `Not changed: ${result.errorMsg}` };
    return { success: true, message: `Idle loss chances are now ${result.data.riskMultiplier}x the tables (kept across restarts).` };
  }
  const flow = simulation.moneyFlow();
  const stats = simulation.stats();
  const risk = typeof simulation.riskMultiplier === "function" ? simulation.riskMultiplier() : 1;
  return {
    success: true,
    message: `Money flow ${flow.enabled ? "on" : "OFF"} (${flow.source}). ` +
      (risk !== 1 ? `Idle loss chances ${risk}x. ` : "") +
      `${stats.queued} member(s) on the window queue; ` +
      `this run: ${stats.settledWindows} window(s) settled in ${stats.passes} pass(es), ${stats.parked} parked, ` +
      `${Math.round(stats.skippedMs / 60000)} min of catch-up skipped.`,
  };
}

// Dev only: sets the stock corp tax rate the CEO otherwise sets in the native
// corp window, for checking member tax without a client.
function executeTaxCommand(session, service, args) {
  const percent = Number(args[0]);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    return { success: false, message: "Usage: /corpmember tax <percent 0-100>" };
  }
  const corporationID = resolveCorporationID(session);
  const described = service.describeCorporation({ corporationID, characterID: resolveCharacterID(session) });
  if (!described || described.success !== true) {
    return { success: false, message: ROLE_ERRORS[described && described.errorMsg] || "Your corporation is not a player corporation." };
  }
  if (!described.data.isCEO) return { success: false, message: "Only the CEO sets the corp tax rate." };
  const setRate = activeTreasury && activeTreasury.setCorporationTaxRate;
  if (typeof setRate !== "function") return { success: false, message: "Setting the tax rate is not available here." };
  const result = setRate(corporationID, percent / 100);
  if (result && result.success === false) return { success: false, message: `Not set: ${result.errorMsg}` };
  return { success: true, message: `Corp tax rate is now ${percent}%. Member windows from now on pay it.` };
}

function executeTreasuryCommand(session, service) {
  const corporationID = resolveCorporationID(session);
  const described = service.describeCorporation({ corporationID, characterID: resolveCharacterID(session) });
  if (!described || described.success !== true) {
    return { success: false, message: ROLE_ERRORS[described && described.errorMsg] || "Your corporation is not a player corporation." };
  }
  const treasury = describeTreasury({
    corporationID,
    characterIDs: described.data.members.map((member) => member.characterID),
  });
  if (!treasury) return { success: false, message: "The background simulation is not running on this server." };
  const lines = [
    `Tax income: ${isk(treasury.totals.tax)} from ${treasury.totals.windows} member window(s) ` +
      `(${isk(treasury.lastDay.tax)} in the last 24h). Wallet divisions total ${isk(treasury.divisionTotal)}. ` +
      `Money flow ${treasury.simulation.moneyFlow.enabled ? "on" : "OFF"}.`,
    ...treasury.byMember.map((entry) => `  ${entry.name}: ${isk(entry.tax)} tax on ${isk(entry.gross)} over ${entry.windows} window(s)`),
    ...treasury.recent.slice(0, 5).map((entry) =>
      `  recent: ${entry.name} ${entry.activity} ${isk(entry.gross)}, tax ${isk(entry.tax)}, ${Math.round(entry.secondsAgo / 60)} min ago`),
  ];
  return { success: true, message: lines.join("\n") };
}

function resolveCorporationID(session) {
  const numeric = Math.trunc(Number(session && (session.corporationID || session.corpid)) || 0);
  return numeric > 0 ? numeric : 0;
}

function resolveCharacterID(session) {
  const numeric = Math.trunc(Number(session && (session.characterID || session.charid)) || 0);
  return numeric > 0 ? numeric : 0;
}

function formatDuration(seconds) {
  const hours = Math.floor(Math.max(0, seconds) / 3600);
  if (hours >= 48) return `${Math.round(hours / 24)}d`;
  return `${hours}h ${Math.floor((Math.max(0, seconds) % 3600) / 60)}m`;
}

function describeTraining(entry) {
  const skills = entry.skills || {};
  const parts = [`${Math.floor(skills.totalSkillPoints || 0).toLocaleString("en-US")} SP`];
  if (skills.qualifiedRung) parts.push(`flies ${skills.qualifiedRung.label}`);
  if (skills.nextRung) {
    parts.push(
      `training for ${skills.nextRung.label} ${Math.floor(skills.nextRung.progress * 100)}%` +
        ` (${formatDuration(skills.nextRung.remainingSeconds)} left)`,
    );
  } else {
    parts.push("top of the ladder");
  }
  if (skills.training) {
    parts.push(`now ${skills.training.name} ${skills.training.level} at ${skills.training.spPerHour} SP/h`);
  }
  return parts.join(", ");
}

function executeCorpMemberCommand(session, argumentText, options = {}) {
  const service = options.service || activeService;
  if (!service) {
    return { success: false, message: "Player corporation members are not running on this server." };
  }
  const [subcommand, ...args] = String(argumentText || "").trim().split(/\s+/).filter(Boolean);
  const corporationID = resolveCorporationID(session);
  if (subcommand === "recruit") {
    return executeRecruitCommand(session, args, {
      recruitment: options.recruitment || activeRecruitment,
      corporationID,
      characterID: resolveCharacterID(session),
    });
  }
  if (subcommand === "sim") return executeSimCommand(session, args);
  if (subcommand === "op" || subcommand === "ops") {
    return executeOpsCommand(args, {
      ops: options.ops || activeOps,
      corporationID,
      characterID: resolveCharacterID(session),
      systemID: Math.trunc(Number(session && (session.solarsystemid2 || session.solarsystemid)) || 0),
    });
  }
  if (PROGRAM_SUBCOMMANDS.includes(subcommand)) {
    return executeProgramsCommand(subcommand, args, {
      programs: options.programs || activePrograms,
      corporationID,
      characterID: resolveCharacterID(session),
      fundCorporation: activeProgramsExtras.fundCorporation,
    });
  }
  if (subcommand === "treasury") return executeTreasuryCommand(session, service);
  if (subcommand === "tax") return executeTaxCommand(session, service, args);
  if (subcommand === "add") {
    const result = service.addMember({
      corporationID,
      careerRole: args[0],
      tier: args[1],
    });
    if (!result || result.success !== true) {
      const errorMsg = result && result.errorMsg || "UNKNOWN";
      if (errorMsg === "PLAYER_CORP_REQUIRED") {
        return { success: false, message: "Join or found a player corporation first." };
      }
      if (errorMsg === "PLAYER_CORP_MEMBER_ROLE_INVALID" || errorMsg === "PLAYER_CORP_MEMBER_TIER_INVALID") {
        return { success: false, message: USAGE };
      }
      return { success: false, message: `Could not add a member: ${errorMsg}` };
    }
    const { member, pilot } = result.data;
    return {
      success: true,
      message: `${pilot.characterName} (${member.tier} ${member.careerRole}, ${member.characterID}) joined your corporation.`,
    };
  }
  if (subcommand === "role") {
    const result = service.setCareerRole({
      corporationID,
      characterID: args[0],
      careerRole: args[1],
      requestedByCharacterID: resolveCharacterID(session),
    });
    if (!result || result.success !== true) {
      const errorMsg = result && result.errorMsg || "UNKNOWN";
      if (errorMsg === "PLAYER_CORP_MEMBER_ROLE_INVALID") return { success: false, message: USAGE };
      return { success: false, message: ROLE_ERRORS[errorMsg] || `Could not change the role: ${errorMsg}` };
    }
    const { member, changed } = result.data;
    return {
      success: true,
      message: changed
        ? `${member.pilot && member.pilot.characterName || member.characterID} is now a ${member.careerRole}; training follows the ${member.careerRole} ladder.`
        : `Already a ${member.careerRole}.`,
    };
  }
  if (subcommand === "list") {
    if (!corporationID) return { success: false, message: "You are not in a corporation." };
    const described = service.describeCorporation({ corporationID, characterID: resolveCharacterID(session) });
    if (!described || described.success !== true) {
      return { success: false, message: ROLE_ERRORS[described && described.errorMsg] || "Your corporation is not a player corporation." };
    }
    const members = described.data.members;
    if (members.length === 0) {
      return { success: true, message: "Your corporation has no NPC members." };
    }
    const lines = members.map((entry) =>
      `${entry.characterID} ${entry.name}: ${entry.tier} ${entry.careerRole}; ${describeTraining(entry)}; ` +
        `wallet ${entry.walletBalance.toLocaleString("en-US")} ISK; ${describeShips(entry)}`);
    const home = described.data.home;
    const header = home
      ? `Home: ${home.stationName}${home.hasOffice ? "" : " (no corp office: rent one there)"}`
      : "Home: none (no HQ station)";
    const hulls = (described.data.corpHangar || []).map((hull) =>
      `corp hangar: ${hull.itemID} ${hull.typeName || hull.name} (division ${hull.division})`);
    return { success: true, message: [`${members.length} NPC member(s). ${header}`, ...lines, ...hulls].join("\n") };
  }
  const characterID = args[0];
  if (subcommand === "pay") {
    // Dev only: creates ISK in a member's wallet.
    const amount = Math.trunc(Number(args[1]) || 0);
    if (!service.isMember(corporationID, characterID) || amount <= 0) return { success: false, message: USAGE };
    const paid = service.postToWallet({
      characterID,
      key: `dev-pay:${characterID}:${Date.now()}`,
      amount,
      reason: "Dev grant",
    });
    return paid.success
      ? { success: true, message: `Paid ${isk(amount)}; wallet now ${isk(paid.data.balance)}.` }
      : shipError(paid, "Could not pay");
  }
  if (subcommand === "ship") {
    // The member looks at its ships now: places its ship order, or takes
    // the kit when the corp has it.
    if (!service.isMember(corporationID, characterID)) return shipError({ errorMsg: "PLAYER_CORP_MEMBER_NOT_FOUND" });
    return service.reviewShip(characterID).then((result) => {
      if (!result || !result.success) return shipError(result, "No ship review");
      const data = result.data || {};
      if (data.taken) return { success: true, message: `Took and fitted a ${data.hull.name}; it is the member's ship now.` };
      if (data.order) {
        return { success: true, message: `Ship order: ${data.order.kind} ${data.order.hullName}` +
          `${data.status && data.status.reason ? ` (${data.status.reason})` : ""}.` };
      }
      return { success: true, message: `No ship order (${data.reason || "nothing needed"}).` };
    });
  }
  if (subcommand === "lose") {
    const result = service.recordLoss({ corporationID, characterID });
    return result.success
      ? { success: true, message: `Lost the ${result.data.hull.name}; the pod flies home.` }
      : shipError(result, "No loss recorded");
  }
  return { success: false, message: USAGE };
}

function describeShips(entry) {
  const parts = [entry.state];
  if (entry.movement) parts.push(`arrives in ${formatDuration(entry.movement.arrivesInSeconds)}`);
  parts.push(entry.ship ? `flies ${entry.ship.name}${entry.ship.source === "corp" ? " (corp)" : ""}` : "no ship");
  const others = (entry.hangar || []).filter((hull) => !hull.active);
  if (others.length > 0) parts.push(`hangar ${others.map((hull) => `${hull.hullID} ${hull.name}`).join(", ")}`);
  if (entry.shipOrder) {
    const order = entry.shipOrder;
    parts.push(order.ready ? `takes a ${order.name} from the corp hangar` : `waits for a ${order.name} (${order.kind})`);
  } else if (entry.nextShip && entry.nextShip.reason === "NOT_TRAINED") {
    parts.push(`training for a ${entry.nextShip.name}`);
  }
  return parts.join(", ");
}

module.exports = {
  USAGE,
  describeTreasury,
  executeCorpMemberCommand,
  getActiveOpSquads,
  getActiveOps,
  getActivePrograms,
  getActiveRecruitment,
  getActiveService,
  getActiveSimulation,
  setActiveOps,
  setActivePrograms,
  setActiveRecruitment,
  setActiveService,
  setActiveSimulation,
};
