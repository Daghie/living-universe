"use strict";

// /corpmember programs, buyback, srp, claim and fund: the dev side of a
// corporation's ore buyback and SRP, for checking them without a client.

const { SRP_HULL_CLASSES } = require("./playerCorpPrograms");

const PROGRAMS_USAGE =
  "Usage: /corpmember programs | /corpmember buyback <percent> | " +
  `/corpmember srp on|off | /corpmember srp idle on|off | /corpmember srp percent <1-100> | ` +
  `/corpmember srp fixed <${SRP_HULL_CLASSES.join("|")}> <isk> | /corpmember srp basis percent|fixed | ` +
  "/corpmember srp limit <isk> | /corpmember claim approve|deny <claimID> | /corpmember fund <isk> [division 1-7]";

const BUYBACK_FIXED_MESSAGE =
  "The buyback is always on and required. Set only its percent: /corpmember buyback <percent>.";

const PROGRAM_ERRORS = Object.freeze({
  PLAYER_CORP_REQUIRED: "Join or found a player corporation first.",
  PLAYER_CORP_PROGRAMS_CEO_REQUIRED: "Only the CEO runs the corp's programs.",
  PLAYER_CORP_BUYBACK_PERCENT_INVALID: "Buyback is 1% to 100% of the ore's value.",
  PLAYER_CORP_PROGRAMS_DIVISION_INVALID: "Divisions are 1 to 7.",
  PLAYER_CORP_SRP_BASIS_INVALID: "SRP pays a percent of hull value or a fixed amount per hull class.",
  PLAYER_CORP_SRP_PERCENT_INVALID: "SRP pays 1% to 100% of hull value.",
  PLAYER_CORP_SRP_CLASS_INVALID: `Hull classes: ${SRP_HULL_CLASSES.join(", ")}.`,
  PLAYER_CORP_SRP_AMOUNT_INVALID: "That fixed amount is out of range.",
  PLAYER_CORP_SRP_LIMIT_INVALID: "That auto-approve limit is out of range.",
  PLAYER_CORP_SRP_CLAIM_NOT_FOUND: "No such SRP claim.",
  PLAYER_CORP_SRP_CLAIM_DECIDED: "That claim was already decided.",
});

function isk(value) {
  return `${Math.round(Number(value) || 0).toLocaleString("en-US")} ISK`;
}

function refusal(result, fallback) {
  const errorMsg = result && result.errorMsg || "UNKNOWN";
  return { success: false, message: PROGRAM_ERRORS[errorMsg] || `${fallback}: ${errorMsg}` };
}

function onOff(word) {
  const value = String(word || "").toLowerCase();
  return value === "on" ? true : value === "off" ? false : null;
}

function describeBuyback(buyback) {
  if (!buyback.enabled) return `Buyback off (set at ${buyback.percent}% ${buyback.mode}).`;
  const sells = buyback.buying
    ? "members sell their idle ore to the corp"
    : buyback.mode === "optional"
      ? `members sell to the market: the corp must pay over ${buyback.breakEvenPercent}% to beat it after tax`
      : "members cannot sell to the corp (no corp office at home)";
  return `Buyback ${buyback.percent}% ${buyback.mode}, paid from division ${buyback.divisionNumber} ` +
    `(${isk(buyback.divisionBalance)}); ${sells}.`;
}

function describeSrp(srp) {
  if (!srp.enabled) return "SRP off.";
  const how = srp.basis === "fixed"
    ? `fixed: ${srp.classes.filter((entry) => entry.fixed > 0).map((entry) => `${entry.label} ${isk(entry.fixed)}`).join(", ") || "no amounts set"}`
    : `${srp.percent}% of hull value`;
  return `SRP on: ${how}; idle losses ${srp.coverIdle ? "covered" : "not covered"}; claims up to ${isk(srp.autoApproveLimit)} ` +
    `pay at once, from division ${srp.divisionNumber} (${isk(srp.divisionBalance)}).`;
}

function describeClaim(claim) {
  const status = claim.status === "pending" ? "waiting for approval" : claim.status;
  return `${claim.claimID} ${claim.name}: ${claim.hullName || claim.typeID} (${isk(claim.amount)} of ${isk(claim.value)}) ${status}` +
    (claim.lastError ? ` (${claim.lastError})` : "");
}

function listPrograms(programs, corporationID, characterID) {
  const described = programs.describe({ corporationID, characterID });
  if (!described.success) return refusal(described, "No programs");
  const data = described.data;
  const lines = [
    describeBuyback(data.buyback),
    describeSrp(data.srp),
    `This week: buyback ${data.week.buyback.windows} window(s), ${data.week.buyback.quantity.toLocaleString("en-US")} units, ` +
      `paid ${isk(data.week.buyback.paid)} for ${isk(data.week.buyback.value)}; SRP ${data.week.srp.paid} paid ` +
      `(${isk(data.week.srp.paidAmount)}), ${data.week.srp.denied} denied, ${data.week.srp.waiting} waiting.`,
    ...data.claims.open.map((claim) => `  open: ${describeClaim(claim)}`),
    ...data.claims.recent.slice(0, 5).map((claim) => `  recent: ${describeClaim(claim)}`),
  ];
  return { success: true, message: lines.join("\n") };
}

function setBuyback(programs, request, args) {
  const first = String(args[0] || "").toLowerCase();
  const patch = { ...request };
  // The buyback is always on and required (#485): there is no switch and no optional mode.
  // Refuse those arguments instead of accepting them and reporting a state the corp never has.
  const mode = String(args[1] || "").toLowerCase();
  if (onOff(first) !== null || (mode && mode !== "required")) {
    return { success: false, message: BUYBACK_FIXED_MESSAGE };
  }
  if (Number.isFinite(Number(first)) && first !== "") {
    patch.percent = Number(first);
  } else {
    return { success: false, message: PROGRAMS_USAGE };
  }
  const result = programs.setBuyback(patch);
  if (!result.success) return refusal(result, "Buyback unchanged");
  const buyback = result.data.buyback;
  return {
    success: true,
    message: buyback.enabled
      ? `Buyback ${buyback.percent}% ${buyback.mode}. Members sell to the corp ` +
        (buyback.mode === "required" ? "always." : `when it beats the market after tax (over ${result.data.breakEvenPercent}%).`)
      : "Buyback off.",
  };
}

function setSrp(programs, request, args) {
  const [first, second, third] = args.map((word) => String(word || "").toLowerCase());
  const patch = { ...request };
  if (onOff(first) !== null) patch.enabled = onOff(first);
  else if (first === "idle" && onOff(second) !== null) patch.coverIdle = onOff(second);
  else if (first === "percent" && second) {
    patch.percent = Number(second);
    patch.basis = "percent";
  } else if (first === "basis" && second) patch.basis = second;
  else if (first === "fixed" && second && third !== undefined) {
    patch.hullClass = second;
    patch.amount = Number(third);
  } else if (first === "limit" && second !== undefined) patch.autoApproveLimit = Number(second);
  else return { success: false, message: PROGRAMS_USAGE };
  const result = programs.setSrp(patch);
  if (!result.success) return refusal(result, "SRP unchanged");
  const srp = result.data.srp;
  return {
    success: true,
    message: srp.enabled
      ? `SRP on: ${srp.basis === "fixed" ? "fixed amounts by hull class" : `${srp.percent}% of hull value`}; ` +
        `idle losses ${srp.coverIdle ? "covered" : "not covered"}; auto-approve up to ${isk(srp.autoApproveLimit)}.`
      : "SRP off.",
  };
}

async function decideClaim(programs, request, args) {
  const action = String(args[0] || "").toLowerCase();
  const claimID = String(args[1] || "");
  if ((action !== "approve" && action !== "deny") || !claimID) return { success: false, message: PROGRAMS_USAGE };
  const result = action === "approve"
    ? await programs.approveClaim({ ...request, claimID })
    : programs.denyClaim({ ...request, claimID });
  if (!result.success) return refusal(result, "Claim unchanged");
  return { success: true, message: describeClaim(result.data.claim) };
}

// Dev only: creates ISK in a corp wallet division, as /corpmember pay does for
// a member, so buyback and SRP can be paid without a client.
async function fund(context, args) {
  const amount = Math.trunc(Number(args[0]) || 0);
  const division = args[1] === undefined ? 1 : Math.trunc(Number(args[1]) || 0);
  if (amount <= 0 || division < 1 || division > 7) return { success: false, message: PROGRAMS_USAGE };
  if (typeof context.fundCorporation !== "function") return { success: false, message: "Funding is not available here." };
  const result = await context.fundCorporation(context.corporationID, 999 + division, amount, context.characterID);
  return result && result.success
    ? { success: true, message: `Division ${division} received ${isk(amount)} (dev grant).` }
    : { success: false, message: `Not funded: ${result && result.errorMsg || "unknown"}` };
}

function executeProgramsCommand(subcommand, args, context = {}) {
  const { programs, corporationID, characterID } = context;
  if (!programs) return { success: false, message: "Corp programs are not running on this server." };
  const request = { corporationID, requestedByCharacterID: characterID };
  if (String(args[0] || "").toLowerCase() === "help") return { success: true, message: PROGRAMS_USAGE };
  if (subcommand === "programs") return listPrograms(programs, corporationID, characterID);
  if (subcommand === "buyback") return setBuyback(programs, request, args);
  if (subcommand === "srp") return setSrp(programs, request, args);
  if (subcommand === "claim") return decideClaim(programs, request, args);
  if (subcommand === "fund") return fund(context, args);
  return { success: false, message: PROGRAMS_USAGE };
}

const PROGRAM_SUBCOMMANDS = Object.freeze(["programs", "buyback", "srp", "claim", "fund"]);

module.exports = {
  PROGRAMS_USAGE,
  PROGRAM_ERRORS,
  PROGRAM_SUBCOMMANDS,
  describeClaim,
  executeProgramsCommand,
};
