"use strict";

// LU Corp UI v2's only door into the corp back end (Tokeiito's playerCorporations).
//
// `corp` is the dependency object Tokeiito's own window reads (playerCorporations/luCommandBridge.js
// buildCorpDependencies): the same member service, the same ops object, the same refusal words. So both
// windows read one corp and every action here is a call his window can make too, with the back end's own
// CEO checks; no game rule is copied. This file only shapes OUR replies, so a change to his window's reply
// shapes never reaches our client. tests/luCorpUiContract.test.js fails when a back-end shape read here
// changes.

const MAX_REFUSED = 40;
const NAME_MAX = 60;
const CORP_REFUSALS = Object.freeze({
  PLAYER_CORP_REQUIRED: "Found or join a player corporation first.",
});
const OFF = "Player corporations are not running on this server.";
const OPS_OFF = "Corp operations are not running on this server.";
const OP_TYPES = new Set(["mining", "fleet", "roam"]);
const MAX_PICKED = 40;
// The back end's own tables (read-only): which fleet role a career flies and which slot takes a role.
const { FLEET_ROLE_BY_CAREER, SLOTS_BY_TYPE } = require("../playerCorporations/playerCorpOps");

// Option C-lite: slots sized to the picked members (each career's fleet role into the slot that takes it);
// every other slot 0. The back end still picks who answers (eligibility), so the CEO checks the preview.
function slotsFor(type, careers) {
  const table = SLOTS_BY_TYPE[type] || {};
  const slots = Object.fromEntries(Object.keys(table).map((slot) => [slot, 0]));
  for (const career of careers) {
    const role = FLEET_ROLE_BY_CAREER[career];
    const slot = Object.keys(table).find((name) => table[name].includes(role));
    if (slot) slots[slot] += 1;
  }
  return slots;
}

const toPositiveInt = (value, fallback = 0) => {
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) && number > 0 ? number : fallback;
};

// What a member is doing, as one key, words and tone (the same order of checks as the Members list in
// Tokeiito's window: an op first, then travel, then a missing ship, then idle work).
const IDLE_WORDS = Object.freeze({
  mining: "Mining on their own", ratting: "Ratting", exploration: "Exploring", manufacturing: "Building",
});
function doingOf(member, opNames) {
  const op = member.op || {};
  if (op.opID) return { key: "op", words: `On ${opNames.get(op.opID) || "an op"}`, tone: "good", opID: op.opID };
  const state = member.state || "docked";
  if (state === "relocating") return { key: "moving", words: "Relocating to the HQ", tone: "accent" };
  if (state === "podded") return { key: "podded", words: "Podded, flying home", tone: "bad" };
  if (!member.ship) return { key: "shipless", words: "Idle, no ship", tone: "warn" };
  const idle = member.idle || {};
  const activity = (idle.inProgress && idle.inProgress.activity) || (idle.lastWindow && idle.lastWindow.activity);
  if (IDLE_WORDS[activity]) return { key: activity, words: IDLE_WORDS[activity], tone: null };
  return { key: "idle", words: "Idle", tone: null };
}

function onlineOf(member) {
  const schedule = member.schedule;
  if (!schedule) return null;
  return schedule.state === "offline" ? "offline" : schedule.state === "break" ? "break" : "online";
}

function shapeMember(member, opNames) {
  const ship = member.ship || null;
  const skills = member.skills || {};
  return {
    characterID: member.characterID,
    name: String(member.name || member.characterID).slice(0, NAME_MAX),
    careerRole: member.careerRole || null,
    careerTitle: member.careerTitle || member.careerRole || null,
    tier: member.tier == null ? null : member.tier,
    walletBalance: Math.round(Number(member.walletBalance) || 0),
    ship: ship ? { typeID: ship.typeID || null, name: String(ship.name || ""), corp: ship.source === "corp" || ship.source === "issued" } : null,
    state: member.state || "docked",
    homeSystemID: toPositiveInt(member.homeSystemID, 0) || null,
    movement: member.movement ? {
      kind: member.movement.kind || null,
      toSystemID: toPositiveInt(member.movement.toSystemID, 0) || null,
      arrivesInSeconds: Number(member.movement.arrivesInSeconds) || 0,
    } : null,
    online: onlineOf(member),
    doing: doingOf(member, opNames),
    warnings: Array.isArray(member.warnings) ? member.warnings.slice(0, 5).map((warning) => (
      typeof warning === "string" ? warning : String(warning && (warning.text || warning.message || warning.code) || ""))) : [],
    nextRung: skills.nextRung ? { label: skills.nextRung.label || null } : null,
  };
}

function shapeRefused(list) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_REFUSED).map((entry) => ({
    characterID: toPositiveInt(entry && entry.characterID, 0),
    name: String(entry && entry.name || "").slice(0, NAME_MAX),
    reason: String(entry && entry.reason || "").slice(0, 120),
    ...(entry && entry.count ? { count: Number(entry.count) || 0 } : {}),
  }));
}

function shapeOp(op) {
  const attendees = Array.isArray(op.attendees) ? op.attendees : [];
  const preview = op.preview || null;
  return {
    opID: String(op.opID),
    serial: op.serial,
    name: String(op.name || "").slice(0, NAME_MAX),
    type: op.type,
    status: op.status,
    staging: op.staging ? { solarSystemID: op.staging.solarSystemID, systemName: op.staging.systemName || null, beltID: op.staging.beltID || null } : null,
    target: op.target ? { name: op.target.name || null, kind: op.target.kind || null } : null,
    slots: (Array.isArray(op.slots) ? op.slots : []).map((slot) => ({ slot: slot.slot, label: slot.label, size: slot.size, used: slot.used })),
    jumpRange: op.jumpRange,
    scheduledInSeconds: op.scheduledInSeconds == null ? null : op.scheduledInSeconds,
    runningSeconds: op.runningSeconds == null ? null : op.runningSeconds,
    // A called mining op holds at its rally point until the CEO's go order
    // (playerCorpOps describe): the card can say so, and show the session end.
    waitingForOrder: op.waitingForOrder === true,
    waitingTimeoutSeconds: op.waitingTimeoutSeconds == null ? null : op.waitingTimeoutSeconds,
    attendees: attendees.slice(0, 60).map((entry) => ({
      characterID: entry.characterID, name: String(entry.name || "").slice(0, NAME_MAX), slot: entry.slot,
      state: entry.state, shipName: entry.shipName || null,
    })),
    preview: preview ? {
      attending: (preview.attending || []).slice(0, 60).map((entry) => ({ characterID: entry.characterID, name: String(entry.name || "").slice(0, NAME_MAX), slot: entry.slot })),
      refused: shapeRefused(preview.refused),
      refusedTotal: Number(preview.refusedTotal) || 0,
      // playerCorpCombatOps squadStrength: the squad against its site, refused at the call under 0.6 (issue 516).
      strength: preview.strength ? { enough: preview.strength.enough !== false, ratio: Number(preview.strength.ratio) || 0 } : null,
    } : null,
  };
}

function shapeReport(report) {
  return {
    opID: report.opID, name: String(report.name || "").slice(0, NAME_MAX), type: report.type,
    closedAtMs: report.closedAtMs || null, durationMs: report.durationMs || 0,
    attended: Array.isArray(report.attendance) ? report.attendance.length : 0,
    endWhy: report.endWhy || null,
  };
}

// The Settings page's read, from the plans the back end already builds (null while the planner is not running).
function settingsOf(plans) {
  if (!plans || typeof plans !== "object") return null;
  const wallets = plans.walletLayout || null;
  return {
    divisions: plans.divisions ? { ...plans.divisions } : null,
    divisionWarnings: Array.isArray(plans.divisionWarnings) ? plans.divisionWarnings.slice(0, 8).map(String) : [],
    wallets: wallets && wallets.layout ? { ...wallets.layout } : null,
    walletWarnings: wallets && Array.isArray(wallets.warnings) ? wallets.warnings.slice(0, 8).map(String) : [],
    fundDivision: plans.blueprintFund ? toPositiveInt(plans.blueprintFund.division, 0) || null : null,
    blockedNotices: plans.blockedNotices ? plans.blockedNotices.on !== false : null,
  };
}

function createLuCorpUiAdapter({ corp, now = Date.now }) {
  if (!corp || typeof corp.getService !== "function" || typeof corp.getOps !== "function") {
    throw new Error("luCorpUi needs the corp dependency object (luCommandBridge.buildCorpDependencies)");
  }
  // The last call of each corp: who came and who could not, kept after an empty op has closed (it closes
  // seconds later and its report does not say why). Memory only, one entry per corp.
  const lastCalls = new Map();

  const service = () => corp.getService();
  const ops = () => corp.getOps();
  const opWords = (result, fallback) => {
    const reason = result && result.data && typeof result.data.message === "string" ? result.data.message : "";
    if (reason) return reason;
    const words = corp.opErrors || {};
    return words[result && result.errorMsg] || `${fallback}: ${(result && result.errorMsg) || "unknown"}`;
  };
  const requireOps = () => {
    const current = ops();
    if (!current) throw new Error(OPS_OFF);
    return current;
  };

  function describe({ characterID, corporationID }) {
    const members = service();
    if (!members) return { corp: null, message: OFF };
    const described = members.describeCorporation({ corporationID, characterID });
    if (!described || described.success !== true) {
      return { corp: null, message: CORP_REFUSALS[described && described.errorMsg] || "No corporation." };
    }
    const data = described.data;
    const current = ops();
    const opsDescribed = current ? current.describe({ corporationID, characterID }) : null;
    const opsData = opsDescribed && opsDescribed.success ? opsDescribed.data : null;
    const opNames = new Map((opsData ? opsData.ops : []).map((op) => [op.opID, op.name]));
    return {
      corp: {
        corporationID: data.corporationID,
        name: data.name,
        ticker: data.ticker,
        isCEO: data.isCEO === true,
        taxRate: data.taxRate,
        home: data.home ? { stationID: data.home.stationID, solarSystemID: data.home.solarSystemID, stationName: data.home.stationName, hasOffice: data.home.hasOffice === true } : null,
        members: (data.members || []).map((member) => shapeMember(member, opNames)),
        ops: opsData ? {
          ops: opsData.ops.map(shapeOp),
          reports: (opsData.reports || []).map(shapeReport),
          limits: opsData.limits ? { maxOpen: opsData.limits.maxOpen, maxSlot: opsData.limits.maxSlot, maxJumpRange: opsData.limits.maxJumpRange } : null,
        } : null,
        settings: settingsOf(data.plans),
        lastCall: lastCalls.get(corporationID) || null,
      },
    };
  }

  // A drafted op: mining, fleet or roam. Staging as Tokeiito's CreateOp picks it: the system asked for, else the
  // corp's home for a mining op with no belt (it waits docked there), else the CEO's current system. The back end
  // checks everything else.
  function createOp({ characterID, corporationID, request, homeSystemID, sessionSystemID }) {
    const type = String(request.type || "mining").toLowerCase();
    if (!OP_TYPES.has(type)) return { ok: false, message: "An op is mining, fleet or roam." };
    const beltID = toPositiveInt(request.stagingBeltID, 0);
    const waitAtHome = type === "mining" && !beltID;
    const result = requireOps().create({
      corporationID,
      requestedByCharacterID: characterID,
      type,
      name: request.name ? String(request.name).slice(0, NAME_MAX) : "",
      stagingSystemID: toPositiveInt(request.stagingSystemID,
        (waitAtHome && toPositiveInt(homeSystemID, 0)) || toPositiveInt(sessionSystemID, 0)),
      stagingBeltID: beltID,
      ...(waitAtHome ? { waitAtHome: true } : {}),
      ...(request.slots && typeof request.slots === "object" && !Array.isArray(request.slots) ? { slots: request.slots } : {}),
      ...(request.target && typeof request.target === "string" ? { target: { kind: request.target } } : {}),
      ...(request.roamLength !== undefined ? { roamLength: Number(request.roamLength) } : {}),
    });
    if (!result || result.success !== true) return { ok: false, message: opWords(result, "No op drafted") };
    const op = result.data && result.data.op;
    if (!op) return { ok: true, message: "Drafted." };
    if (waitAtHome) {
      return { ok: true, opID: op.opID, message: `Drafted ${op.name}. Called, its members wait docked at home. ` +
        "Waiting for your order: select its miners in LU Command and right-click a belt to send them." };
    }
    return { ok: true, opID: op.opID, message: `Drafted ${op.name}. Check who would come, then call it.` };
  }

  function callOp({ characterID, corporationID, opID }) {
    const result = requireOps().callOp({ corporationID, requestedByCharacterID: characterID, opID: String(opID || "") });
    if (!result || result.success !== true) return { ok: false, message: opWords(result, "Not called") };
    const data = result.data || {};
    const op = data.op || { opID: String(opID || ""), name: "The op" };
    const refused = shapeRefused(data.refused);
    const attending = Number(data.attending) || 0;
    lastCalls.set(corporationID, { opID: op.opID, name: op.name, atMs: now(), attending, refused });
    return {
      ok: true,
      attending,
      refused,
      message: `${op.name} called: ${attending} member(s) answered` + (refused.length ? `, ${refused.length} could not.` : "."),
    };
  }

  function recallOp({ characterID, corporationID, opID }) {
    const result = requireOps().recall({ corporationID, requestedByCharacterID: characterID, opID: String(opID || "") });
    if (!result || result.success !== true) return { ok: false, message: opWords(result, "Not recalled") };
    const data = result.data || {};
    if (data.report) return { ok: true, message: `${data.report.name} is over; the report is in.` };
    return { ok: true, message: `${data.op ? data.op.name : "The op"}: recalled; everyone heads home.` };
  }

  function closeOp({ characterID, corporationID, opID }) {
    const result = requireOps().closeOp({ corporationID, requestedByCharacterID: characterID, opID: String(opID || "") });
    if (!result || result.success !== true) return { ok: false, message: opWords(result, "Not closed") };
    const data = result.data || {};
    if (data.report) return { ok: true, message: `${data.report.name} is over; the report is in.` };
    const op = data.op;
    if (!op) return { ok: true, message: "Closed." };
    return { ok: true, message: op.status === "cancelled" ? `${op.name} cancelled.` : `${op.name} closes once everyone is home.` };
  }

  // "Select and send" (option C-lite): an op drafted with slots for the picked members, staged at the picked
  // system (a mining op waits docked at home: its miners go to a belt from LU Command). Not called here.
  function quickOp({ characterID, corporationID, request, homeSystemID, sessionSystemID }) {
    const type = String(request.type || "fleet").toLowerCase();
    if (!OP_TYPES.has(type)) return { ok: false, message: "An op is mining, fleet or roam." };
    const picked = new Set((Array.isArray(request.characterIDs) ? request.characterIDs : []).slice(0, MAX_PICKED)
      .map((id) => toPositiveInt(id, 0)).filter(Boolean));
    if (!picked.size) return { ok: false, message: "Pick members first." };
    const members = service();
    if (!members) return { ok: false, message: OFF };
    const described = members.describeCorporation({ corporationID, characterID });
    if (!described || described.success !== true) return { ok: false, message: CORP_REFUSALS[described && described.errorMsg] || "No corporation." };
    const careers = (described.data.members || []).filter((member) => picked.has(member.characterID)).map((member) => member.careerRole);
    if (!careers.length) return { ok: false, message: "None of the picked pilots is a member." };
    const slots = slotsFor(type, careers);
    if (!Object.values(slots).some((size) => size > 0)) return { ok: false, message: `None of the picked members has a slot on a ${type} op.` };
    const made = createOp({
      characterID, corporationID, homeSystemID, sessionSystemID,
      request: {
        type, slots, name: request.name,
        ...(type === "mining" ? {} : { stagingSystemID: request.stagingSystemID }),
        ...(type === "fleet" ? { target: "hold" } : {}),
      },
    });
    if (!made.ok) return made;
    const madeSlots = Object.values(slots).reduce((sum, size) => sum + size, 0);
    const without = careers.length - madeSlots;
    return { ...made, message: `${made.message} ${madeSlots} slot(s) for the picked members` +
      (without ? ` (${without} picked member(s) have no slot on a ${type} op)` : "") +
      "; the server still picks who answers - check \"Would come now\" before you call." };
  }

  // The Settings actions: the same calls LU Command's window makes, with the back end's own CEO checks and words.
  function callOf(name, { characterID, corporationID }, payload, fallback) {
    const call = corp.calls && corp.calls[name];
    if (typeof call !== "function") return { ok: false, message: fallback };
    const result = call({ characterID, corporationID, payload });
    return result && typeof result === "object" ? result : { ok: false, message: fallback };
  }
  const setDivisions = ({ layout, ...who }) => callOf("SetDivisionLayout", who, { layout }, "Hangar divisions are not running on this server.");
  const setWallets = ({ layout, ...who }) => callOf("SetWalletLayout", who, { layout }, "Wallet choice is not running on this server.");
  const setFundDivision = ({ division, ...who }) => callOf("SetBlueprintFundDivision", who, { division }, "The blueprint fund is not running on this server.");
  const setBlockedNotices = ({ on, ...who }) => callOf("SetBlockedNotices", who, { on }, "Blocked job mail is not running on this server.");

  // At login: the CEO's one summary of the jobs blocked now (a mail), once per login. Never throws.
  function loginNotice({ characterID, corporationID, sessionKey }) {
    try {
      const call = corp.calls && corp.calls.BlockedNoticesLogin;
      if (typeof call !== "function") return { sent: 0 };
      const result = call({ characterID, corporationID, payload: { sessionKey } });
      return { sent: Number(result && result.sent) || 0 };
    } catch (_) {
      return { sent: 0 };
    }
  }

  function homeSystemOf(corporationID) {
    const members = service();
    if (!members || typeof members.getHome !== "function") return 0;
    const home = members.getHome(corporationID);
    return home ? toPositiveInt(home.solarSystemID, 0) : 0;
  }

  return Object.freeze({ describe, createOp, quickOp, callOp, recallOp, closeOp, homeSystemOf, setDivisions, setWallets, setFundDivision, setBlockedNotices, loginNotice });
}

module.exports = { createLuCorpUiAdapter, _testing: { doingOf, shapeMember, shapeOp, shapeRefused, slotsFor } };
