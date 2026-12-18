"use strict";

// /corpmember recruit: the Recruitment tab from chat. With no arguments it
// lists reputation, the cap, programs and open applications; the rest change
// them. "pulse" is for development: it draws hours of applicants at once.

const { CAREER_ROLES } = require("./playerCorpMemberService");

const RECRUIT_USAGE =
  "Usage: /corpmember recruit | recruit accept <applicationID> | recruit reject <applicationID> | " +
  `recruit campaign general [days] | recruit campaign <${CAREER_ROLES.join("|")}> [days] | ` +
  "recruit bonus <career> <isk> | recruit starter on|off | recruit division <1-7> | recruit pulse <hours>";

// Refusals in words, shared with LU Command's Corp window.
const RECRUIT_ERRORS = Object.freeze({
  PLAYER_CORP_REQUIRED: "Join or found a player corporation first.",
  PLAYER_CORP_RECRUIT_CEO_REQUIRED: "Only the CEO runs recruitment.",
  PLAYER_CORP_MEMBER_ROLE_INVALID: "Unknown career.",
  PLAYER_CORP_APPLICATION_NOT_FOUND: "That application is gone: accepted, rejected or expired.",
  PLAYER_CORP_RECRUIT_CORP_FULL: "Your corporation is full. The CEO's Corporation Management skills set the member cap.",
  PLAYER_CORP_RECRUIT_BONUS_TOO_LOW: "That applicant wants a bigger join bonus than your corp offers for its career.",
  PLAYER_CORP_RECRUIT_WALLET_TOO_LOW: "The recruitment wallet division cannot cover it (the corp's wallet, not yours).",
  PLAYER_CORP_RECRUIT_WALLET_FAILED: "The corp wallet did not answer; nothing was paid.",
  PLAYER_CORP_RECRUIT_WALLET_PENDING: "The corp wallet has not confirmed the payment yet. It is retried automatically and never charged twice.",
  PLAYER_CORP_JOIN_BONUS_INTENT_PENDING: "Acceptance is being saved. The wallet will be charged after that save is confirmed.",
  PLAYER_CORP_JOIN_BONUS_PROGRESS_PENDING: "The signing bonus is still settling. Recruitment will retry it.",
  PLAYER_CORP_JOIN_BONUS_CREDIT_PENDING: "The pilot's signing bonus is still settling. Recruitment will retry it.",
  PLAYER_CORP_RECRUIT_COMPLETION_PENDING: "Acceptance is still being finalized. Recruitment will retry it.",
  PLAYER_CORP_RECRUIT_MEMBER_IDENTITY_CONFLICT: "The saved pilot does not match this application. Acceptance needs review.",
  PLAYER_CORP_RECRUIT_BUSY: "Recruitment is busy with another payment; try again in a moment.",
  PLAYER_CORP_RECRUIT_CAMPAIGN_RUNNING: "A campaign like that is already running.",
  PLAYER_CORP_RECRUIT_CAMPAIGN_INVALID: "Pick a general or targeted campaign.",
  PLAYER_CORP_RECRUIT_CAMPAIGN_DAYS: "A campaign runs from 1 to 7 days.",
  PLAYER_CORP_RECRUIT_BONUS_INVALID: "A join bonus is from 0 to 1,000,000,000 ISK.",
  PLAYER_CORP_RECRUIT_DIVISION_INVALID: "Pick a wallet division from 1 to 7.",
  PLAYER_CORP_RECRUIT_PULSE_INVALID: "Pulse from 1 to 168 hours.",
  PLAYER_CORP_MEMBER_RANGE_EXHAUSTED: "No member identities are left.",
});

function isk(value) {
  return `${Math.round(Number(value) || 0).toLocaleString("en-US")} ISK`;
}

function hoursText(seconds) {
  const hours = Math.max(0, Number(seconds) || 0) / 3600;
  return hours >= 48 ? `${Math.round(hours / 24)}d` : `${Math.floor(hours)}h ${Math.floor((hours % 1) * 60)}m`;
}

function percent(fraction) {
  return `${Math.round((Number(fraction) || 0) * 100)}%`;
}

function recruitError(result, fallback) {
  const errorMsg = result && result.errorMsg || "UNKNOWN";
  let message = RECRUIT_ERRORS[errorMsg] || `${fallback}: ${errorMsg}`;
  const data = result && result.data || {};
  if (errorMsg === "PLAYER_CORP_RECRUIT_BONUS_TOO_LOW") {
    message = `That applicant wants ${isk(data.ask)}; your ${data.careerRole} join bonus is ${isk(data.bonus)}.`;
  }
  if (errorMsg === "PLAYER_CORP_RECRUIT_CORP_FULL" && data.cap) {
    message = `Your corporation is full: ${data.cap.members} of ${data.cap.limit} members. ` +
      "The CEO's Corporation Management skills set the cap.";
  }
  if (errorMsg === "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW" && data.needed) {
    message = `The corp's ${data.divisionName || "recruitment division"} (corp wallet division ${data.divisionNumber || "?"}) ` +
      `holds ${isk(data.balance)}; this hire costs ${isk(data.needed)}. Hires are paid from the corp wallet, not yours.`;
  }
  return { success: false, message };
}

function describeAcceptance(data) {
  const parts = [`${data.name} (${data.tier} ${data.careerRole}) joined your corporation`];
  if (data.bonus > 0) parts.push(`with a ${isk(data.bonus)} join bonus from division ${data.division - 999}`);
  if (data.broughtHull) parts.push(`flying its own ${data.broughtHull}`);
  if (data.starterHull) parts.push(`with a starter ${data.starterHull}`);
  return `${parts.join(", ")}.${data.note ? ` Note: ${data.note}.` : ""}`;
}

function describeStatus(data) {
  const lines = [];
  const rep = data.reputation;
  lines.push(`Reputation ${rep.score} (${rep.tier}): ${rep.factors.map((factor) =>
    `${factor.points >= 0 ? "+" : ""}${factor.points} ${factor.detail}`).join(", ")}.`);
  lines.push(`About ${data.applicationsPerDay} applications a day, ${percent(data.veteranShare)} veterans. ` +
    `Members ${data.cap.members} of ${data.cap.limit}${data.cap.full ? " (full)" : ""}.`);
  lines.push(`Recruitment pays from division ${data.divisionNumber}: ${isk(data.divisionBalance)}. ` +
    `Starter program ${data.starterProgram ? "on" : "off"}.`);
  lines.push(`Shares: ${data.careers.map((career) =>
    `${career.role} ${percent(career.share)}${career.targeted ? "*" : ""}` +
    (career.joinBonus ? ` (bonus up to ${isk(career.joinBonus)}, covers ${percent(career.bonusCoverage)} of asks)` : "")).join(", ")}.`);
  lines.push("Each hire is paid what it asks, up to its career's bonus.");
  for (const campaign of data.campaigns.filter((entry) => entry.status !== "ended")) {
    lines.push(`Campaign ${campaign.label}: ${campaign.status === "paying" ? "paying" : `${hoursText(campaign.endsInSeconds)} left`}.`);
  }
  if (data.applications.length === 0) lines.push("No open applications.");
  for (const application of data.applications) {
    lines.push(`${application.applicationID} ${application.name}: ${application.tier} ${application.careerRole}, ` +
      `${Math.round(application.skillPoints / 100_000) / 10}M SP` +
      (application.hull ? `, brings a ${application.hull}` : "") +
      `, wants ${isk(application.ask)}${application.meetsAsk ? "" : " (more than offered)"}, ` +
      `expires in ${hoursText(application.expiresInSeconds)}.`);
  }
  return lines.join("\n");
}

function executeRecruitCommand(session, args, context) {
  const { recruitment, corporationID, characterID } = context;
  if (!recruitment) return { success: false, message: "Recruitment is not running on this server." };
  const [action, ...rest] = args;
  const base = { corporationID, requestedByCharacterID: characterID };
  if (!action || action === "list") {
    const described = recruitment.describe({ corporationID, characterID });
    return described.success
      ? { success: true, message: describeStatus(described.data) }
      : recruitError(described, "No recruitment");
  }
  if (action === "accept") {
    return recruitment.accept({ ...base, applicationID: rest[0] }).then((result) => (result.success
      ? { success: true, message: describeAcceptance(result.data) }
      : recruitError(result, "Not accepted")));
  }
  if (action === "reject") {
    const result = recruitment.reject({ ...base, applicationID: rest[0] });
    return result.success
      ? { success: true, message: `Rejected ${result.data.name}.` }
      : recruitError(result, "Not rejected");
  }
  if (action === "campaign") {
    const target = String(rest[0] || "").toLowerCase();
    const request = target === "general"
      ? { ...base, kind: "general", days: rest[1] }
      : { ...base, kind: "targeted", careerRole: target, days: rest[1] };
    if (!target) return { success: false, message: RECRUIT_USAGE };
    return recruitment.startCampaign(request).then((result) => (result.success
      ? {
        success: true,
        message: `${result.data.label} runs for ${result.data.campaign.days}d; paid ${isk(result.data.campaign.cost)}.`,
      }
      : recruitError(result, "No campaign")));
  }
  if (action === "bonus") {
    const result = recruitment.setJoinBonus({ ...base, careerRole: rest[0], amount: rest[1] });
    return result.success
      ? {
        success: true,
        message: `The ${result.data.careerRole} join bonus is up to ${isk(result.data.amount)}; each hire is paid what it asks.`,
      }
      : recruitError(result, "Bonus unchanged");
  }
  if (action === "starter") {
    const value = String(rest[0] || "").toLowerCase();
    if (value !== "on" && value !== "off") return { success: false, message: RECRUIT_USAGE };
    const result = recruitment.setStarterProgram({ ...base, enabled: value === "on" });
    return result.success
      ? { success: true, message: `The starter program is ${result.data.enabled ? "on" : "off"}.` }
      : recruitError(result, "Starter program unchanged");
  }
  if (action === "division") {
    const result = recruitment.setDivision({ ...base, division: rest[0] });
    return result.success
      ? { success: true, message: `Recruitment pays from division ${result.data.division - 999}.` }
      : recruitError(result, "Division unchanged");
  }
  if (action === "pulse") {
    const result = recruitment.pulse({ corporationID, hours: rest[0] });
    if (!result.success) return recruitError(result, "No pulse");
    const opened = result.data.opened;
    return {
      success: true,
      message: opened.length === 0
        ? "Nobody applied."
        : `${opened.length} applied: ${opened.map((entry) => `${entry.applicationID} ${entry.name} (${entry.tier} ${entry.careerRole})`).join(", ")}.`,
    };
  }
  return { success: false, message: RECRUIT_USAGE };
}

module.exports = {
  RECRUIT_ERRORS,
  RECRUIT_USAGE,
  describeAcceptance,
  executeRecruitCommand,
};
