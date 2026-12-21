"use strict";

// Recruitment for player corporations: NPC pilots apply, and the CEO accepts
// or rejects them. Nothing here runs per tick. A corp's pulse is settled when
// its recruitment is read or changed: every whole hour since the last
// settlement draws its applications from a random stream seeded by the corp
// and the hour, so settling late or often gives the same applicants. Only the
// hours whose applicants would still be open are drawn, which caps catch-up.
// What that cap and the open-application limit cost is counted into history,
// so applicants nobody saw do not vanish without a trace.
//
// A corp with a paid campaign is also settled once an hour by sweep(), and its
// CEO gets an EVE mail from the corp naming applicants nobody has seen yet. A
// corp with a payment whose outcome is unknown is swept too, which retries it.
// Only those corps are swept: a few per server, read by ID, never the table.
//
// Reputation (playerCorpReputation.js) sets the volume. The programs tilt it:
// - a general campaign doubles volume while it runs;
// - a targeted campaign multiplies one career's share of applicants;
// - a join bonus per career is the most the corp will pay: an accepted
//   applicant is paid what it asked, from a corp wallet division to the new
//   member's wallet. The more of a career's asks it covers, the larger that
//   career's share;
// - the starter program raises rookie volume. dynamicCorp: it no longer buys
//   the rookie a hull; every recruit with no hull places a starter ship
//   order and the corp builds its first ship (lib/lu/playerCorpMemberShips).
// The member cap is the CEO's Corporation Management skills, as in EVE.
//
// Corp wallet writes carry a command ID per application or campaign, which
// the wallet authority dedupes, and every multi-step payment records its
// progress on the row first, so a restart resumes it instead of paying twice.
// The authority replays a command ID's first answer, a refusal too, so each
// acceptance of an application pays its join bonus under its own ID
// (bonusAttempt on the application; playerCorpPrograms attemptCommandID): an
// application goes back with its next attempt after a bonus refused for want
// of ISK, and after a bonus that was paid and refunded. A refund the wallet
// definitely refused is tried under a new ID (steps.refundTry). An
// application with no attempt that the old code offered again after a refund
// (its refund receipt, read through corpWallet.receiptOf) starts at attempt 1
// (bonusAttemptOf).

const {
  CAREER_ROLES,
  CAREER_TITLES,
} = require("./playerCorpMemberService");
const {
  HULL_SOURCE_BROUGHT,
} = require("./playerCorpMemberShips");
const { rungOfStep } = require("./careers/corpLadders");
const { attemptCommandID } = require("./playerCorpPrograms");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFINITE_JOIN_REFUSALS = new Set([
  "PLAYER_CORP_MEMBER_ROLE_INVALID",
  "PLAYER_CORP_MEMBER_TIER_INVALID",
  "PLAYER_CORP_REQUIRED",
  "PLAYER_CORP_MEMBER_IDENTITY_FAILED",
]);
const PULSE_MS = HOUR_MS;
const APPLICATION_TTL_MS = DAY_MS;
const MAX_OPEN_APPLICATIONS = 40;
const MAX_HISTORY = 30;
const MAX_CAMPAIGN_DAYS = 7;
// Ended campaigns stay listed this long.
const CAMPAIGN_KEEP_MS = 3 * DAY_MS;
const MAX_DEV_PULSE_HOURS = 168;
// The sweep runs this long after each whole hour, once that hour can be drawn.
const SWEEP_OFFSET_MS = 60 * 1000;
// A campaign corp stays swept this long after the campaign ends, so the hour
// the campaign ended in is drawn and announced.
const SWEEP_TAIL_MS = 2 * PULSE_MS;

const GENERAL_COST_PER_DAY = 8_000_000;
const TARGETED_COST_PER_DAY = 15_000_000;
const GENERAL_VOLUME_MULTIPLIER = 2;
// A targeted campaign multiplies its career's weight by this; a join bonus
// multiplies it by up to BONUS_WEIGHT_MAX, in proportion to the share of the
// career's asking applicants, rookies and veterans, whose ask it covers.
// Together they make a hauler about 90% of applicants.
const TARGETED_ROLE_WEIGHT = 10;
const BONUS_WEIGHT_MAX = 5;
const STARTER_ROOKIE_MULTIPLIER = 1.5;
const MAX_JOIN_BONUS = 1_000_000_000;

// Applications per day from reputation 0 to 100, and the share of veterans.
const APPLICATIONS_PER_DAY_MIN = 1;
const APPLICATIONS_PER_DAY_MAX = 6;
const VETERAN_SHARE_MIN = 0.03;
const VETERAN_SHARE_MAX = 0.15;

// the hauler career is merged into the industrialist's, which
// takes its weight (15 + 10).
const BASE_ROLE_WEIGHTS = Object.freeze({
  miner: 30,
  combat: 25,
  logistics: 8,
  explorer: 12,
  industrialist: 25,
});
// What a rookie who asks for a bonus asks, roughly; half ask nothing.
// Veterans always ask, ten times as much.
const ROOKIE_ASK = Object.freeze({
  miner: 2_000_000,
  hauler: 5_000_000,
  combat: 4_000_000,
  logistics: 5_000_000,
  explorer: 3_000_000,
  industrialist: 3_000_000,
});
const ROOKIE_NO_ASK_SHARE = 0.5;
const VETERAN_ASK_MULTIPLIER = 10;
// An ask is the typical ask times a factor drawn evenly from this range.
const ASK_SPREAD_MIN = 0.6;
const ASK_SPREAD_MAX = 1.4;
// A veteran sometimes joins in its own hull: the second rung of its ladder.
const VETERAN_HULL_CHANCE = 0.4;

// The CEO's skills that set the member cap, and attribute 191
// (corporationMemberBonus) per level. The SDE's value wins over these.
const MEMBER_CAP_SKILLS = Object.freeze([
  { typeID: 3363, name: "Corporation Management", perLevel: 20 },
  { typeID: 3731, name: "Megacorp Management", perLevel: 100 },
  { typeID: 3732, name: "Empire Control", perLevel: 400 },
  { typeID: 12241, name: "Sovereignty", perLevel: 2000 },
]);
const MEMBER_BONUS_ATTRIBUTE_ID = 191;

const WALLET_DIVISION_FIRST = 1000;
const WALLET_DIVISION_LAST = 1006;
const PLAYER_DONATION_ENTRY_TYPE = 10;
const FILETIME_UNIX_EPOCH = 116444736000000000n;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round(Number(value) || 0);
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function refusal(errorMsg, data) {
  return { success: false, errorMsg, ...(data ? { data } : {}) };
}

// A corp wallet division as the Treasury tab names it: 1 is the master wallet.
function walletDivision(accountKey) {
  const number = toPositiveInt(accountKey, WALLET_DIVISION_FIRST) - WALLET_DIVISION_FIRST + 1;
  return {
    division: number + WALLET_DIVISION_FIRST - 1,
    divisionNumber: number,
    divisionName: number === 1 ? "Master Wallet" : `Division ${number}`,
  };
}

// What accepting an application takes from the recruitment division: its ask,
// once the career's join bonus covers it.
function hireCost(application) {
  return Math.max(0, roundIsk(application && application.ask));
}

// The share of asks drawn around typicalAsk that an offer covers.
function askCovered(offer, typicalAsk) {
  const low = typicalAsk * ASK_SPREAD_MIN;
  const high = typicalAsk * ASK_SPREAD_MAX;
  return Math.max(0, Math.min(1, (offer - low) / (high - low)));
}

// The share of a career's asking applicants, rookies and veterans weighted by
// how many of each arrive, whose ask a join bonus covers. Applicants who ask
// nothing are left out: every bonus covers them, so they tilt nothing.
function bonusCoverage(role, bonus, rookieAskersPerDay, veteransPerDay) {
  const offer = Math.max(0, Number(bonus) || 0);
  const askers = rookieAskersPerDay + veteransPerDay;
  if (offer <= 0 || askers <= 0) return 0;
  const rookies = askCovered(offer, ROOKIE_ASK[role]);
  const veterans = askCovered(offer, ROOKIE_ASK[role] * VETERAN_ASK_MULTIPLIER);
  return (rookies * rookieAskersPerDay + veterans * veteransPerDay) / askers;
}

// FNV-1a then mulberry32: a small seeded stream, stable across Node versions.
function createRandom(seedText) {
  let hash = 2166136261;
  for (const char of String(seedText)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  let state = hash || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(lambda, random) {
  if (!(lambda > 0)) return 0;
  const limit = Math.exp(-lambda);
  let count = 0;
  let product = random();
  while (product > limit && count < 50) {
    count += 1;
    product *= random();
  }
  return count;
}

function corporationAgeDays(corporation, nowMs) {
  const raw = corporation && (corporation.createdAt || corporation.createDate || corporation.createDateTime);
  if (raw === undefined || raw === null || raw === "" || raw === 0 || raw === "0") return NaN;
  let createdMs = NaN;
  const text = String(raw).trim();
  if (/^\d{15,}$/.test(text)) {
    createdMs = Number((BigInt(text) - FILETIME_UNIX_EPOCH) / 10000n);
  } else {
    createdMs = Date.parse(text);
  }
  return Number.isFinite(createdMs) ? Math.max(0, (nowMs - createdMs) / DAY_MS) : NaN;
}

function emptyRecruitment(corporationID, nowMs) {
  return {
    corporationID,
    pulsedThroughWindow: Math.floor(nowMs / PULSE_MS) - 1,
    nextApplicationSerial: 1,
    // Applications up to this serial were announced to, or seen by, the CEO.
    seenThroughSerial: 0,
    nextCampaignSerial: 1,
    devPulses: 0,
    applications: [],
    campaigns: [],
    joinBonuses: {},
    division: WALLET_DIVISION_FIRST,
    starterProgram: false,
    history: [],
    pendingAcceptance: null,
    updatedAtMs: nowMs,
  };
}

function createRecruitment(deps = {}) {
  const {
    store,
    members,
    ladders,
    reputation,
    corpWallet,
    getCorporationRecord,
  } = deps;
  for (const [name, value] of Object.entries({ store, members, ladders, reputation, corpWallet, getCorporationRecord })) {
    if (!value) throw new TypeError(`createRecruitment requires ${name}`);
  }
  const getSolarSystemByID = typeof deps.getSolarSystemByID === "function" ? deps.getSolarSystemByID : () => null;
  const playerMemberCount = typeof deps.playerMemberCount === "function" ? deps.playerMemberCount : () => 1;
  const skillLevel = typeof deps.skillLevel === "function" ? deps.skillLevel : () => 0;
  const memberBonusPerLevel = typeof deps.memberBonusPerLevel === "function" ? deps.memberBonusPerLevel : () => null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // The Monitor's "Recruitment rate": a live read, so a change applies to the next hour drawn.
  const recruitmentRate = typeof deps.recruitmentRate === "function"
    ? () => { const rate = Number(deps.recruitmentRate()); return Number.isFinite(rate) && rate > 0 ? rate : 1; }
    : () => 1;
  const confirmAcceptance = typeof deps.confirmAcceptance === "function" ? deps.confirmAcceptance : null;
  // Tells the CEO about new applicants: ({ corporationID, ceoID, corporationName,
  // applications }) -> { success }. Without one, nobody is told.
  const notifyCEO = typeof deps.notifyCEO === "function" ? deps.notifyCEO : null;
  const setTimer = deps.setTimer || ((fn, ms) => {
    const handle = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpRecruitment", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearTimer = deps.clearTimer || ((handle) => clearTimeout(handle));
  const inFlight = new Set();
  // The last refused acceptance logged per corp, so a CEO pressing Accept
  // again and again for the same reason logs it once.
  const lastRefusalLogged = new Map();
  // The last failed join bonus refund logged per corp: a kept abandon answers
  // every Accept in its corp until the refund goes through, so its reason is
  // logged once, not on each press or sweep.
  const lastRefundFailureLogged = new Map();
  // Corps with a paid campaign running or just ended: the ones sweep() settles.
  const swept = new Set();
  let sweepTimer = null;
  let stopped = false;

  function careerTitle(role) {
    return CAREER_TITLES[role] || role;
  }

  function applicantName(application) {
    return String(application && application.pilot && application.pilot.characterName || application.characterID);
  }

  // ---- reading and the pulse ----

  function load(corporationID, nowMs) {
    const row = store.getRecruitment(corporationID);
    if (!row) return { row: emptyRecruitment(corporationID, nowMs), created: true };
    return {
      row: {
        ...emptyRecruitment(corporationID, nowMs),
        ...row,
        applications: Array.isArray(row.applications) ? row.applications : [],
        campaigns: Array.isArray(row.campaigns) ? row.campaigns : [],
        history: Array.isArray(row.history) ? row.history : [],
        joinBonuses: row.joinBonuses && typeof row.joinBonuses === "object" ? row.joinBonuses : {},
      },
      created: false,
    };
  }

  function save(row) {
    const saved = store.saveRecruitment({ ...row, updatedAtMs: now() });
    return saved && saved.success === true
      ? { success: true }
      : saved || { success: false, errorMsg: "PLAYER_CORP_RECRUIT_WRITE_FAILED" };
  }

  function memberCap(corporation) {
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    const ceoID = toPositiveInt(corporation.ceoID, 0);
    const skills = MEMBER_CAP_SKILLS.map((skill) => {
      const fromData = Number(memberBonusPerLevel(skill.typeID));
      return {
        typeID: skill.typeID,
        name: skill.name,
        level: ceoID ? Math.max(0, Math.min(5, Math.trunc(Number(skillLevel(ceoID, skill.typeID)) || 0))) : 0,
        perLevel: Number.isFinite(fromData) && fromData > 0 ? fromData : skill.perLevel,
      };
    });
    const limit = skills.reduce((sum, skill) => sum + skill.level * skill.perLevel, 0);
    const count = Math.max(0, Math.trunc(Number(playerMemberCount(corporationID)) || 0)) +
      members.listMembers(corporationID).length;
    return { limit, members: count, free: Math.max(0, limit - count), full: count >= limit, skills };
  }

  function reputationContext(corporation, cap, nowMs) {
    const home = members.getHome(corporation.corporationID);
    const system = home && home.solarSystemID ? getSolarSystemByID(home.solarSystemID) : null;
    return {
      corporation,
      memberCount: cap.members,
      homeSecurity: system && Number.isFinite(Number(system.security)) ? Number(system.security) : NaN,
      taxRate: Number(corporation.taxRate) || 0,
      ageDays: corporationAgeDays(corporation, nowMs),
      nowMs,
    };
  }

  function campaignActiveAt(campaign, atMs) {
    return campaign.status === "active" &&
      Number(campaign.startedAtMs) <= atMs && atMs < Number(campaign.endsAtMs);
  }

  // The conditions one hour's applicants are drawn under.
  function conditionsAt(row, score, atMs) {
    const active = row.campaigns.filter((campaign) => campaignActiveAt(campaign, atMs));
    const general = active.some((campaign) => campaign.kind === "general");
    const targeted = new Set(active.filter((campaign) => campaign.kind === "targeted").map((campaign) => campaign.careerRole));
    const fraction = Math.max(0, Math.min(100, score)) / 100;
    const perDay = (APPLICATIONS_PER_DAY_MIN + (APPLICATIONS_PER_DAY_MAX - APPLICATIONS_PER_DAY_MIN) * fraction) *
      (general ? GENERAL_VOLUME_MULTIPLIER : 1) * recruitmentRate();
    const veteranShare = VETERAN_SHARE_MIN + (VETERAN_SHARE_MAX - VETERAN_SHARE_MIN) * fraction;
    const rookiePerDay = perDay * (1 - veteranShare) * (row.starterProgram ? STARTER_ROOKIE_MULTIPLIER : 1);
    const veteranPerDay = perDay * veteranShare;
    const coverage = {};
    const weights = CAREER_ROLES.map((role) => {
      coverage[role] = bonusCoverage(role, row.joinBonuses[role], rookiePerDay * (1 - ROOKIE_NO_ASK_SHARE), veteranPerDay);
      const bonusFactor = 1 + (BONUS_WEIGHT_MAX - 1) * coverage[role];
      return [role, BASE_ROLE_WEIGHTS[role] * (targeted.has(role) ? TARGETED_ROLE_WEIGHT : 1) * bonusFactor];
    });
    return { rookiePerDay, veteranPerDay, weights, coverage, general, targeted };
  }

  function pickRole(weights, random) {
    const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
    let roll = random() * total;
    for (const [role, weight] of weights) {
      roll -= weight;
      if (roll < 0) return role;
    }
    return weights[weights.length - 1][0];
  }

  function askFor(role, tier, random) {
    const spread = ASK_SPREAD_MIN + (ASK_SPREAD_MAX - ASK_SPREAD_MIN) * random();
    if (tier === "veteran") return Math.round(ROOKIE_ASK[role] * VETERAN_ASK_MULTIPLIER * spread / 100_000) * 100_000;
    if (random() < ROOKIE_NO_ASK_SHARE) return 0;
    return Math.round(ROOKIE_ASK[role] * spread / 100_000) * 100_000;
  }

  // ladders are per corp.
  function rungHull(role, index, corporationID) {
    // a step may have several fits (Miner variants); its first one.
    const rung = rungOfStep(ladders.getLadder(role, corporationID), index);
    return rung && rung.hullTypeID ? { typeID: rung.hullTypeID, name: rung.hullName || rung.label } : null;
  }

  // Draws one hour's applicants. The stream is consumed in a fixed order, so
  // the same seed always gives the same applicants.
  function drawApplicants(row, conditions, random, hours) {
    const lambda = (conditions.rookiePerDay + conditions.veteranPerDay) * (hours * HOUR_MS) / DAY_MS;
    const count = poisson(lambda, random);
    const veteranOdds = conditions.veteranPerDay / Math.max(1e-9, conditions.rookiePerDay + conditions.veteranPerDay);
    const drawn = [];
    for (let index = 0; index < count; index += 1) {
      const tier = random() < veteranOdds ? "veteran" : "rookie";
      const careerRole = pickRole(conditions.weights, random);
      const ask = askFor(careerRole, tier, random);
      const bringsHull = tier === "veteran" && random() < VETERAN_HULL_CHANCE;
      const offset = random();
      drawn.push({ tier, careerRole, ask, bringsHull, offset });
    }
    return drawn;
  }

  function openApplication(row, corporationID, drawn, createdAtMs) {
    if (row.applications.length >= MAX_OPEN_APPLICATIONS) return null;
    const prepared = members.prepareRecruit({ corporationID, careerRole: drawn.careerRole, tier: drawn.tier });
    if (!prepared || prepared.success !== true) {
      if (log) log.warn(`[PlayerCorpRecruitment] applicant identity failed corp=${corporationID}: ${prepared && prepared.errorMsg}`);
      return null;
    }
    const serial = toPositiveInt(row.nextApplicationSerial, 1);
    row.nextApplicationSerial = serial + 1;
    const application = {
      applicationID: `${corporationID}-${serial}`,
      serial,
      careerRole: drawn.careerRole,
      tier: drawn.tier,
      ask: drawn.ask,
      skillPoints: prepared.data.skillPoints,
      actorNumber: prepared.data.actorNumber,
      characterID: prepared.data.characterID,
      pilot: prepared.data.pilot,
      hull: drawn.bringsHull ? rungHull(drawn.careerRole, 1, corporationID) : null,
      createdAtMs,
      expiresAtMs: createdAtMs + APPLICATION_TTL_MS,
    };
    row.applications.push(application);
    return application;
  }

  function remember(row, entry) {
    row.history = [...row.history, entry].slice(-MAX_HISTORY);
  }

  // Expires old applications, draws every whole hour since the last pulse and
  // drops campaigns that ended long ago. Returns whether the row changed.
  function settle(row, corporation, nowMs) {
    let changed = false;
    const open = [];
    for (const application of row.applications) {
      if (Number(application.expiresAtMs) > nowMs) {
        open.push(application);
        continue;
      }
      remember(row, {
        applicationID: application.applicationID,
        name: applicantName(application),
        careerRole: application.careerRole,
        tier: application.tier,
        outcome: "expired",
        atMs: Number(application.expiresAtMs),
      });
      changed = true;
    }
    row.applications = open;
    const lastWindow = Math.floor(nowMs / PULSE_MS) - 1;
    const pulsedThrough = toPositiveInt(row.pulsedThroughWindow, 0);
    const oldestOpenWindow = Math.floor((nowMs - APPLICATION_TTL_MS) / PULSE_MS);
    const firstWindow = Math.max(pulsedThrough + 1, oldestOpenWindow);
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    let score = null;
    const scoreNow = () => {
      if (score === null) score = reputation.evaluate(reputationContext(corporation, memberCap(corporation), nowMs)).score;
      return score;
    };
    // Applicants nobody saw: expired before a settle drew them, or turned
    // away because the open list was full.
    const unseen = { expired: 0, fromCampaign: 0, full: 0, lastMs: 0 };
    const missApplicant = (kind, conditions, atMs) => {
      unseen[kind] += 1;
      if (kind === "expired" && (conditions.general || conditions.targeted.size > 0)) unseen.fromCampaign += 1;
      unseen.lastMs = Math.max(unseen.lastMs, atMs);
    };
    // Hours older than a day are not drawn. Those a paid campaign covered are
    // still counted, from the same seeded stream, so the money leaves a trace.
    const skippedLast = Math.min(lastWindow, oldestOpenWindow - 1);
    if (skippedLast > pulsedThrough) {
      const windows = new Set();
      for (const campaign of row.campaigns) {
        if (campaign.status !== "active" || !campaign.startedAtMs || !campaign.endsAtMs) continue;
        const from = Math.max(pulsedThrough + 1, Math.floor(Number(campaign.startedAtMs) / PULSE_MS));
        const to = Math.min(skippedLast, Math.floor(Number(campaign.endsAtMs) / PULSE_MS));
        for (let window = from; window <= to; window += 1) {
          if (campaignActiveAt(campaign, window * PULSE_MS + PULSE_MS / 2)) windows.add(window);
        }
      }
      for (const window of windows) {
        const startMs = window * PULSE_MS;
        const conditions = conditionsAt(row, scoreNow(), startMs + PULSE_MS / 2);
        const random = createRandom(`${corporationID}:${window}`);
        for (const drawn of drawApplicants(row, conditions, random, 1)) {
          missApplicant("expired", conditions, startMs + Math.floor(drawn.offset * PULSE_MS) + APPLICATION_TTL_MS);
        }
      }
    }
    if (lastWindow >= firstWindow) {
      for (let window = firstWindow; window <= lastWindow; window += 1) {
        const startMs = window * PULSE_MS;
        const conditions = conditionsAt(row, scoreNow(), startMs + PULSE_MS / 2);
        const random = createRandom(`${corporationID}:${window}`);
        for (const drawn of drawApplicants(row, conditions, random, 1)) {
          const createdAtMs = startMs + Math.floor(drawn.offset * PULSE_MS);
          if (createdAtMs + APPLICATION_TTL_MS <= nowMs) {
            missApplicant("expired", conditions, createdAtMs + APPLICATION_TTL_MS);
            continue;
          }
          if (row.applications.length >= MAX_OPEN_APPLICATIONS) {
            missApplicant("full", conditions, createdAtMs);
            continue;
          }
          openApplication(row, corporationID, drawn, createdAtMs);
        }
      }
    }
    if (unseen.expired > 0) {
      remember(row, {
        applicationID: null,
        name: `${unseen.expired} applicant${unseen.expired === 1 ? "" : "s"}` +
          (unseen.fromCampaign > 0 ? ` (${unseen.fromCampaign} from paid campaign hours)` : ""),
        careerRole: null,
        tier: null,
        outcome: "expired unseen",
        count: unseen.expired,
        fromCampaign: unseen.fromCampaign,
        atMs: Math.min(nowMs, unseen.lastMs),
      });
      changed = true;
    }
    if (unseen.full > 0) {
      remember(row, {
        applicationID: null,
        name: `${unseen.full} applicant${unseen.full === 1 ? "" : "s"}`,
        careerRole: null,
        tier: null,
        outcome: "turned away (list full)",
        count: unseen.full,
        atMs: Math.min(nowMs, unseen.lastMs),
      });
      changed = true;
    }
    if (lastWindow !== row.pulsedThroughWindow) {
      row.pulsedThroughWindow = lastWindow;
      changed = true;
    }
    const kept = row.campaigns.filter((campaign) =>
      campaign.status !== "active" || Number(campaign.endsAtMs) + CAMPAIGN_KEEP_MS > nowMs);
    if (kept.length !== row.campaigns.length) {
      row.campaigns = kept;
      changed = true;
    }
    return changed;
  }

  function resolveCorporation(corporationID) {
    const corporation = corporationID ? getCorporationRecord(corporationID) : null;
    return corporation && !corporation.isNPC ? corporation : null;
  }

  // A paid campaign is running, or ended recently enough that its last hour
  // may not be drawn yet.
  function campaignRunning(row, nowMs) {
    return row.campaigns.some((campaign) => campaign.status === "paying" ||
      (campaign.status === "active" && Number(campaign.endsAtMs) + SWEEP_TAIL_MS > nowMs));
  }

  // The sweep has work in this corp: a campaign to draw for, or a payment to
  // retry, so an uncertain one does not wait for someone to open the window.
  function needsSweep(row, nowMs) {
    return Boolean(row.pendingAcceptance) || campaignRunning(row, nowMs);
  }

  // The corp's recruitment row settled to now and saved if it moved. Starts
  // any payment a restart interrupted.
  function touch(corporation, nowMs = now()) {
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    const { row, created } = load(corporationID, nowMs);
    const changed = settle(row, corporation, nowMs);
    if (changed || created) {
      const saved = save(row);
      if (!saved.success && log) log.warn(`[PlayerCorpRecruitment] pulse not saved corp=${corporationID}: ${saved.errorMsg}`);
    }
    if (needsSweep(row, nowMs)) swept.add(corporationID);
    if (!inFlight.has(corporationID) && (row.pendingAcceptance || row.campaigns.some((campaign) => campaign.status === "paying"))) {
      resumePending(corporationID).catch((error) => {
        if (log) log.warn(`[PlayerCorpRecruitment] resume failed corp=${corporationID}: ${error.message}`);
      });
    }
    return row;
  }

  function requireCorporation(request, needCEO) {
    const corporation = resolveCorporation(toPositiveInt(request.corporationID, 0));
    if (!corporation) return { error: refusal("PLAYER_CORP_REQUIRED") };
    if (needCEO && toPositiveInt(corporation.ceoID, 0) !== toPositiveInt(request.requestedByCharacterID, 0)) {
      return { error: refusal("PLAYER_CORP_RECRUIT_CEO_REQUIRED") };
    }
    return { corporation };
  }

  // ---- the CEO's settings ----

  function setJoinBonus(request = {}) {
    const checked = requireCorporation(request, true);
    if (checked.error) return checked.error;
    const role = String(request.careerRole || "").trim().toLowerCase();
    if (!CAREER_ROLES.includes(role)) return refusal("PLAYER_CORP_MEMBER_ROLE_INVALID");
    const amount = roundIsk(request.amount);
    if (!Number.isFinite(Number(request.amount)) || amount < 0 || amount > MAX_JOIN_BONUS) {
      return refusal("PLAYER_CORP_RECRUIT_BONUS_INVALID", { max: MAX_JOIN_BONUS });
    }
    // Settled first, so the hours before the change keep the old bonus.
    const row = touch(checked.corporation);
    row.joinBonuses = { ...row.joinBonuses, [role]: amount };
    const saved = save(row);
    return saved.success ? { success: true, data: { careerRole: role, amount } } : saved;
  }

  function setStarterProgram(request = {}) {
    const checked = requireCorporation(request, true);
    if (checked.error) return checked.error;
    const row = touch(checked.corporation);
    row.starterProgram = Boolean(request.enabled);
    const saved = save(row);
    return saved.success ? { success: true, data: { enabled: row.starterProgram } } : saved;
  }

  function setDivision(request = {}) {
    const checked = requireCorporation(request, true);
    if (checked.error) return checked.error;
    const division = Math.trunc(Number(request.division) || 0);
    const accountKey = division >= 1 && division <= 7 ? WALLET_DIVISION_FIRST + division - 1 : division;
    if (accountKey < WALLET_DIVISION_FIRST || accountKey > WALLET_DIVISION_LAST) {
      return refusal("PLAYER_CORP_RECRUIT_DIVISION_INVALID");
    }
    const row = touch(checked.corporation);
    row.division = accountKey;
    const saved = save(row);
    return saved.success ? { success: true, data: { division: accountKey } } : saved;
  }

  function campaignCost(kind, days) {
    return (kind === "general" ? GENERAL_COST_PER_DAY : TARGETED_COST_PER_DAY) * days;
  }

  // Debits a corp division once per command ID. A throw or an uncertain
  // result means the debit may have committed: the wallet authority runs in
  // its own process and can commit, then time out. Such a refusal carries
  // uncertain: true, and the caller must retry with the same command ID, which
  // the authority answers from its receipt, rather than give up.
  async function debit(corporationID, division, amount, description, commandID, counterpartyID, bonusProtocol) {
    const durableBonus = bonusProtocol === 1;
    const source = durableBonus ? "player-corp-recruitment-bonus" : "player-corp-recruitment-legacy-bonus";
    let result;
    try {
      result = await corpWallet.adjust(corporationID, division, -amount, {
        description,
        entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
        ownerID1: corporationID,
        // The stock journal names ownerID2 as the recipient; 0 reads "Item 0".
        ownerID2: toPositiveInt(counterpartyID, 0) || corporationID,
        referenceID: toPositiveInt(counterpartyID, 0) || corporationID,
        ...(durableBonus ? { idempotencyKey: commandID } : {}),
      }, bonusProtocol === undefined ? { commandID } : { commandID, source });
    } catch (error) {
      // The debit may have landed: the caller retries under the same command ID. The fixed 'unsure' text is what the boot pin
      // 'wallet/scheduler non-ok outcome handled' looks for; the amount prints whole (display only).
      if (log) log.warn(`[PlayerCorpRecruitment] fund move of ${Math.round(amount)} ISK unsure: ${error.message} (join bonus, retried under ${commandID})`);
      return { ...refusal("PLAYER_CORP_RECRUIT_WALLET_PENDING", { message: error.message }), uncertain: true };
    }
    if (result?.fingerprintMismatch || result?.uncertain || (bonusProtocol !== undefined &&
        (typeof result?.success !== "boolean" || result.pending || result.errorMsg === "IDEMPOTENCY_KEY_REUSED"))) {
      if (log) log.warn(`[PlayerCorpRecruitment] fund move of ${Math.round(amount)} ISK unsure: ${result?.errorMsg || "no answer"} (join bonus, retried under ${commandID})`);
      return { ...refusal("PLAYER_CORP_RECRUIT_WALLET_PENDING", { message: result?.errorMsg }), uncertain: true };
    }
    if (result && result.success) return { success: true };
    // A definite refusal (INSUFFICIENT_FUNDS, CORPORATION_NOT_FOUND) moved nothing and is never 'unsure'.
    if (log && result && result.errorMsg !== "INSUFFICIENT_FUNDS" && result.errorMsg !== "CORPORATION_NOT_FOUND") {
      log.warn(`[PlayerCorpRecruitment] fund move of ${Math.round(amount)} ISK unsure: ${result.errorMsg || "no answer"} (join bonus, retried under ${commandID})`);
    }
    return refusal(result && result.errorMsg === "INSUFFICIENT_FUNDS"
      ? "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW"
      : "PLAYER_CORP_RECRUIT_WALLET_FAILED", { message: result && result.errorMsg });
  }

  async function credit(corporationID, division, amount, description, commandID, durable = false) {
    try {
      const result = await corpWallet.adjust(corporationID, division, amount, {
        description,
        entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
        ownerID1: corporationID,
        ownerID2: corporationID,
        referenceID: corporationID,
        ...(durable ? { idempotencyKey: commandID } : {}),
      }, { commandID });
      const certain = result && !result.pending && !result.uncertain && !result.fingerprintMismatch &&
        result.errorMsg !== "IDEMPOTENCY_KEY_REUSED";
      if (certain && result.success === true) return { success: true };
      // Only a definite refusal can advance the refund command ID.
      const definite = Boolean(certain && result.success === false);
      // An answer that is not a definite refusal may have moved the ISK: the fixed 'unsure' text (whole ISK display only).
      if (!definite && log) log.warn(`[PlayerCorpRecruitment] fund move of ${Math.round(amount)} ISK unsure: ${(result && result.errorMsg) || "no answer"} (refund, retried under ${commandID})`);
      return { ...refusal("PLAYER_CORP_RECRUIT_WALLET_FAILED", { message: result && result.errorMsg }), definite };
    } catch (error) {
      if (log) log.warn(`[PlayerCorpRecruitment] fund move of ${Math.round(amount)} ISK unsure: ${error.message} (refund, retried under ${commandID})`);
      return refusal("PLAYER_CORP_RECRUIT_WALLET_FAILED", { message: error.message });
    }
  }

  // The bonus attempt of a pending acceptance's application. One the old code
  // offered again after a paid-and-refunded bonus has no bonusAttempt: its
  // <key>:bonus would replay that success while no ISK moves, so a refund
  // receipt under <key>:bonus-refund (corpWallet.receiptOf) starts it at
  // attempt 1. No receipt reader, no receipt or an unreadable one: attempt 0,
  // as before.
  function bonusAttemptOf(corporationID, pending) {
    const stored = pending.application.bonusAttempt;
    if (stored !== undefined && stored !== null) return toPositiveInt(stored, 0);
    if (typeof corpWallet.receiptOf !== "function") return 0;
    try {
      const receipt = corpWallet.receiptOf(corporationID, `${pending.key}:bonus-refund`);
      return receipt && receipt.result && receipt.result.success === true ? 1 : 0;
    } catch (error) {
      if (log) log.warn(`[PlayerCorpRecruitment] refund receipt unreadable key=${pending.key}: ${error.message}`);
      return 0;
    }
  }

  // A join bonus refund's command ID: the attempt's refund ID, then
  // :retry:<n> after the wallet definitely refused it (steps.refundTry). The
  // suffix keeps a retry apart from a later attempt's own refund ID.
  function refundCommandID(pending) {
    const base = bonusCommandID(pending, "bonus-refund");
    const refundTry = toPositiveInt(pending.steps.refundTry, 0);
    return refundTry ? `${base}:retry:${refundTry}` : base;
  }

  // Starts a campaign, paid up front from the recruitment division.
  async function startCampaign(request = {}) {
    const checked = requireCorporation(request, true);
    if (checked.error) return checked.error;
    const kind = String(request.kind || "").trim().toLowerCase();
    if (kind !== "general" && kind !== "targeted") return refusal("PLAYER_CORP_RECRUIT_CAMPAIGN_INVALID");
    const careerRole = kind === "targeted" ? String(request.careerRole || "").trim().toLowerCase() : null;
    if (kind === "targeted" && !CAREER_ROLES.includes(careerRole)) return refusal("PLAYER_CORP_MEMBER_ROLE_INVALID");
    const days = request.days === undefined || request.days === null ? 1 : Math.trunc(Number(request.days) || 0);
    if (days < 1 || days > MAX_CAMPAIGN_DAYS) return refusal("PLAYER_CORP_RECRUIT_CAMPAIGN_DAYS", { max: MAX_CAMPAIGN_DAYS });
    const corporationID = toPositiveInt(checked.corporation.corporationID, 0);
    if (inFlight.has(corporationID)) return refusal("PLAYER_CORP_RECRUIT_BUSY");
    inFlight.add(corporationID);
    try {
      const nowMs = now();
      const row = touch(checked.corporation, nowMs);
      const running = row.campaigns.find((campaign) =>
        campaign.kind === kind && campaign.careerRole === careerRole &&
        (campaign.status === "paying" || Number(campaign.endsAtMs) > nowMs));
      if (running) return refusal("PLAYER_CORP_RECRUIT_CAMPAIGN_RUNNING", { campaign: cloneValue(running) });
      const serial = toPositiveInt(row.nextCampaignSerial, 1);
      const campaign = {
        campaignID: serial,
        kind,
        careerRole,
        days,
        cost: campaignCost(kind, days),
        division: row.division,
        commandID: `pcr-campaign:${corporationID}:${serial}`,
        status: "paying",
        orderedAtMs: nowMs,
        startedAtMs: null,
        endsAtMs: null,
      };
      row.nextCampaignSerial = serial + 1;
      row.campaigns = [...row.campaigns, campaign];
      const saved = save(row);
      if (!saved.success) return saved;
      const paid = await payCampaign(checked.corporation, serial);
      if (paid && paid.success) swept.add(corporationID);
      return paid;
    } finally {
      inFlight.delete(corporationID);
    }
  }

  function campaignLabel(campaign) {
    return campaign.kind === "general"
      ? "General recruitment"
      : `${careerTitle(campaign.careerRole)}s wanted`;
  }

  async function payCampaign(corporation, campaignID) {
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    const before = load(corporationID, now()).row.campaigns.find((entry) => entry.campaignID === campaignID);
    if (!before || before.status !== "paying") return refusal("PLAYER_CORP_RECRUIT_CAMPAIGN_INVALID");
    const paid = await debit(corporationID, before.division, before.cost,
      `Recruitment campaign: ${campaignLabel(before)}, ${before.days}d`, before.commandID, 0);
    const nowMs = now();
    const { row } = load(corporationID, nowMs);
    settle(row, corporation, nowMs);
    const index = row.campaigns.findIndex((entry) => entry.campaignID === campaignID);
    if (index < 0) return refusal("PLAYER_CORP_RECRUIT_CAMPAIGN_INVALID");
    if (paid.uncertain) {
      // It may have been paid. The campaign stays "paying", which also keeps
      // the CEO from ordering it again, and the next touch retries it under
      // the same command ID, so it is never charged twice.
      if (log) log.warn(`[PlayerCorpRecruitment] campaign payment uncertain corp=${corporationID} campaign=${campaignID}: ${paid.data && paid.data.message}`);
      save(row);
      // The hourly sweep retries it, with no window open or restart.
      swept.add(corporationID);
      return paid;
    }
    if (!paid.success) {
      // A refused debit moved nothing: the campaign is dropped.
      row.campaigns = row.campaigns.filter((entry) => entry.campaignID !== campaignID);
      save(row);
      return paid;
    }
    const campaign = {
      ...row.campaigns[index],
      status: "active",
      startedAtMs: nowMs,
      endsAtMs: nowMs + row.campaigns[index].days * DAY_MS,
    };
    row.campaigns = row.campaigns.map((entry, at) => (at === index ? campaign : entry));
    const saved = save(row);
    if (!saved.success) return saved;
    return { success: true, data: { campaign: cloneValue(campaign), label: campaignLabel(campaign) } };
  }

  // ---- applications ----

  function findApplication(row, applicationID) {
    const id = String(applicationID || "").trim();
    return row.applications.find((entry) => entry.applicationID === id || String(entry.serial) === id) || null;
  }

  function reject(request = {}) {
    const checked = requireCorporation(request, true);
    if (checked.error) return checked.error;
    const row = touch(checked.corporation);
    const application = findApplication(row, request.applicationID);
    if (!application) return refusal("PLAYER_CORP_APPLICATION_NOT_FOUND");
    row.applications = row.applications.filter((entry) => entry !== application);
    remember(row, {
      applicationID: application.applicationID,
      name: applicantName(application),
      careerRole: application.careerRole,
      tier: application.tier,
      outcome: "rejected",
      atMs: now(),
    });
    const saved = save(row);
    return saved.success ? { success: true, data: { name: applicantName(application) } } : saved;
  }

  // The starter hull a rookie of this career would get: the first rung's.
  // shown only; the corp builds it through a starter ship order.
  function starterHullFor(role, corporationID) {
    return rungHull(role, 0, corporationID) || null;
  }

  // Every refusal of an acceptance is logged once per corp, application and
  // reason; the window shows it to the CEO.
  async function accept(request = {}) {
    const result = await acceptOnce(request);
    const corporationID = toPositiveInt(request.corporationID, 0);
    if (result && result.success) {
      lastRefusalLogged.delete(corporationID);
      return result;
    }
    // A payment whose outcome is unknown is still pending, not refused; it
    // was logged where it was held.
    if (result && result.uncertain) return result;
    const data = (result && result.data) || {};
    const reason = `${(result && result.errorMsg) || "UNKNOWN"}${data.needed !== undefined ? ` needed=${data.needed} balance=${data.balance}` : ""}`;
    const key = `${String(request.applicationID || "")}|${reason}`;
    if (log && lastRefusalLogged.get(corporationID) !== key) {
      log.info(`[PlayerCorpRecruitment] acceptance refused corp=${corporationID} application=${String(request.applicationID || "")}: ${reason}`);
    }
    if (corporationID) lastRefusalLogged.set(corporationID, key);
    return result;
  }

  async function acceptOnce(request = {}) {
    const checked = requireCorporation(request, true);
    if (checked.error) return checked.error;
    const corporation = checked.corporation;
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    if (inFlight.has(corporationID)) return refusal("PLAYER_CORP_RECRUIT_BUSY");
    inFlight.add(corporationID);
    try {
      const row = touch(corporation);
      if (row.pendingAcceptance) {
        const resumed = await runAcceptance(corporation);
        const pendingID = resumed && resumed.data && resumed.data.applicationID;
        if (pendingID === String(request.applicationID || "")) return resumed;
        // A payment whose outcome is unknown holds the acceptance; starting
        // another would overwrite it.
        if (resumed && resumed.uncertain) return resumed;
      }
      const latest = load(corporationID, now()).row;
      const application = findApplication(latest, request.applicationID);
      if (!application) return refusal("PLAYER_CORP_APPLICATION_NOT_FOUND");
      const cap = memberCap(corporation);
      if (cap.full) return refusal("PLAYER_CORP_RECRUIT_CORP_FULL", { cap });
      // The offer is the most the corp pays; the applicant is paid its ask.
      const offer = Math.max(0, roundIsk(latest.joinBonuses[application.careerRole]));
      const ask = hireCost(application);
      if (offer < ask) {
        return refusal("PLAYER_CORP_RECRUIT_BONUS_TOO_LOW", { ask: application.ask, bonus: offer, careerRole: application.careerRole });
      }
      const bonus = ask;
      // no starter hull is bought; a recruit with no hull
      // places a starter ship order once it joins.
      const starter = null;
      const starterNote = null;
      const total = bonus;
      // The hire is paid from the corp wallet division recruitment uses (the
      // master wallet unless the CEO picked another), never the CEO's own.
      const balance = Number(corpWallet.getBalance(corporationID, latest.division)) || 0;
      if (total > 0 && balance < total) {
        return refusal("PLAYER_CORP_RECRUIT_WALLET_TOO_LOW", { needed: total, balance, ...walletDivision(latest.division) });
      }
      latest.applications = latest.applications.filter((entry) => entry !== application);
      const acceptanceAttempt = toPositiveInt(application.acceptanceAttempt, 0);
      const attempt = Math.max(acceptanceAttempt, bonusAttemptOf(corporationID, { application, key: `pcr-accept:${corporationID}:${application.serial}` }));
      latest.pendingAcceptance = {
        application: { ...application, bonusAttempt: attempt, acceptanceAttempt: attempt },
        key: `pcr-accept:${corporationID}:${application.serial}${attempt ? `:${attempt}` : ""}`,
        paymentProtocol: 1,
        division: latest.division,
        bonus,
        starter,
        starterNote,
        steps: {},
        startedAtMs: now(),
      };
      const saved = save(latest);
      if (!saved.success) return saved;
      return await runAcceptance(corporation);
    } finally {
      inFlight.delete(corporationID);
    }
  }

  function savePending(corporationID, update) {
    const { row } = load(corporationID, now());
    if (!row.pendingAcceptance) return null;
    row.pendingAcceptance = update(row.pendingAcceptance);
    const saved = save(row);
    if (!saved.success && log) log.warn(`[PlayerCorpRecruitment] acceptance progress not saved corp=${corporationID}`);
    return saved.success ? row.pendingAcceptance : null;
  }

  function bonusCommandID(pending, phase) {
    const base = `${pending.key}:${phase}`;
    // Protocol 1 stores the attempt in pending.key. Legacy attempts use the
    // suffix recorded on the application. Reopening either keeps its old ID.
    return pending.paymentProtocol === 1 ? base : attemptCommandID(base, pending.application.bonusAttempt);
  }

  // Abandons an acceptance before the member joined, refunding what was paid.
  // The application goes back with its bonusAttempt one higher, in the same
  // save, when this attempt's bonus ID is spent: refused for want of ISK
  // (noFunds; definite, no ISK moved under it, also when replayed), or paid
  // and refunded. Accepting it again then pays under a new command ID instead
  // of replaying the old answer. A paid bonus is refunded under the attempt's
  // own refund ID, with the abandon saved on the acceptance first: a refund
  // that fails or whose outcome is unknown keeps the acceptance (swept, and
  // resumed here by runAcceptance), so the application is not offered again
  // until the corp has its ISK back.
  async function abandon(corporationID, pending, errorMsg, { noFunds = false } = {}) {
    const attempt = toPositiveInt(pending.application.bonusAttempt, 0);
    let refunded = pending.steps.bonusRefunded === true;
    if (pending.steps.bonusPaid && pending.bonus > 0 && !refunded) {
      if (!pending.steps.abandoning) {
        const marked = load(corporationID, now()).row;
        if (!marked.pendingAcceptance) return refusal(errorMsg, { applicationID: pending.application.applicationID });
        marked.pendingAcceptance = { ...marked.pendingAcceptance, steps: { ...marked.pendingAcceptance.steps, abandoning: errorMsg } };
        const saved = save(marked);
        if (!saved.success) return pendingRefusal(corporationID, pending, refusal("PLAYER_CORP_RECRUIT_WALLET_PENDING", { message: "abandon not saved" }));
        pending = marked.pendingAcceptance;
      }
      // The Wallet may commit the refund before Game can save this abandon or retry.
      if (!flushAcceptance()) {
        return pendingRefusal(corporationID, pending, { errorMsg: "PLAYER_CORP_JOIN_BONUS_INTENT_PENDING" });
      }
      const back = await credit(corporationID, pending.division, pending.bonus, "Join bonus refund",
        refundCommandID(pending), pending.paymentProtocol === 1);
      if (!back.success) {
        const reason = `${back.errorMsg}${back.data && back.data.message ? ` (${back.data.message})` : ""}`;
        const logKey = `${pending.key}|${reason}`;
        if (log && lastRefundFailureLogged.get(corporationID) !== logKey) {
          // The boot pin 'wallet/scheduler non-ok outcome handled' fails a caller line matching 'failed .* timed out'. An unknown outcome
          // repeats the same command ID -> the fixed retry-safe text; a definite refusal takes a NEW id on the next try (refundTry) ->
          // say 'refused', never 'failed'. The fixed text also comes from credit() itself; this line names the refund.
          if (back.definite) {
            log.warn(`[PlayerCorpRecruitment] join bonus refund refused key=${pending.key} attempt=${attempt}: ${reason} (a definite refusal; the next try takes a new id)`);
          } else {
            log.warn(`[PlayerCorpRecruitment] fund move of ${Math.round(pending.bonus)} ISK unsure: ${reason} (join bonus refund, retried under ${refundCommandID(pending)})`);
          }
        }
        lastRefundFailureLogged.set(corporationID, logKey);
        // A definite refusal is replayed for ever under its ID: the next try
        // takes the next one, counted only in this save. An unknown outcome
        // repeats the same ID.
        if (back.definite) {
          savePending(corporationID, (current) => ({
            ...current, steps: { ...current.steps, refundTry: toPositiveInt(current.steps.refundTry, 0) + 1 },
          }));
        }
        swept.add(corporationID);
        return { ...refusal("PLAYER_CORP_RECRUIT_WALLET_PENDING", { applicationID: pending.application.applicationID }), uncertain: true };
      }
      lastRefundFailureLogged.delete(corporationID);
      refunded = true;
      pending = savePending(corporationID, (current) => ({ ...current, steps: { ...current.steps, bonusRefunded: true } })) || pending;
    }
    if (pending.steps.starterHull) {
      await credit(corporationID, pending.division, pending.starter.price, "Starter hull refund", `${pending.key}:starter-refund`);
    }
    const { row } = load(corporationID, now());
    const application = noFunds || refunded
      ? { ...pending.application, bonusAttempt: attempt + 1 }
      : pending.application;
    row.pendingAcceptance = null;
    if (Number(application.expiresAtMs) > now() && !findApplication(row, application.applicationID)) {
      const nextApplication = pending.paymentProtocol === 1
        ? { ...application, acceptanceAttempt: toPositiveInt(application.acceptanceAttempt, 0) + 1 }
        : application;
      row.applications = [...row.applications, nextApplication];
    }
    const reoffered = save(row);
    if (!reoffered.success) return pendingRefusal(corporationID, pending, reoffered);
    // The outcome of a held acceptance that will never join. Closing it before
    // the abort's save would hide whether the refund or the refusal won.
    if (log) {
      log.info(`[PlayerCorpRecruitment] acceptance abandoned key=${pending.key}: ${errorMsg}${refunded ? " (join bonus refunded)" : ""}`);
    }
    const data = { applicationID: application.applicationID };
    if (errorMsg === "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW") {
      // The division can lose funds after the preflight balance was read.
      Object.assign(data, walletDivision(pending.division), {
        needed: pending.bonus,
        balance: Number(corpWallet.getBalance(corporationID, pending.division)) || 0,
      });
    }
    return refusal(errorMsg, data);
  }

  // A wallet step whose outcome is unknown leaves the acceptance pending;
  // the next touch or hourly sweep resumes it under the same command IDs.
  function pendingRefusal(corporationID, pending, paid) {
    if (log) {
      // Name the step that could not be confirmed. A wallet answer may carry
      // its own message; an intent write failure only has its errorMsg.
      const detail = (paid.data && paid.data.message) || paid.errorMsg || "no answer";
      log.warn(`[PlayerCorpRecruitment] acceptance payment uncertain key=${pending.key}: ${detail}`);
    }
    swept.add(corporationID);
    return { ...refusal(paid.errorMsg, { applicationID: pending.application.applicationID }), uncertain: true };
  }

  function flushAcceptance() {
    if (!confirmAcceptance) return true;
    try {
      return confirmAcceptance()?.success === true;
    } catch (error) {
      if (log) log.warn("[PlayerCorpRecruitment] acceptance persistence pending: " + error.message);
      return false;
    }
  }

  // Pays the join bonus, buys the starter hull, adds the member and credits
  // its wallet. Each step is recorded before the next, and wallet steps reuse
  // their command IDs, so a resumed acceptance pays nothing twice.
  async function runAcceptance(corporation) {
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    let pending = load(corporationID, now()).row.pendingAcceptance;
    if (!pending) return refusal("PLAYER_CORP_APPLICATION_NOT_FOUND");
    let application = pending.application;
    const name = applicantName(application);
    // An abandon a failed refund or a restart cut off is finished, never joined.
    if (pending.steps.abandoning) return abandon(corporationID, pending, pending.steps.abandoning);

    const durableBonus = pending.paymentProtocol === 1;
    // The wallet authority can commit independently of the recruitment table.
    // It must always be possible to find the same applicant and key after boot.
    if (pending.bonus > 0 && !flushAcceptance()) {
      return pendingRefusal(corporationID, pending, { errorMsg: "PLAYER_CORP_JOIN_BONUS_INTENT_PENDING" });
    }
    if (pending.bonus > 0 && !pending.steps.bonusPaid) {
      // This acceptance's try: attempt 0 (or an application saved before
      // attempts) is <key>:bonus, so an acceptance in flight keeps its ID. An
      // application with no attempt gets one (bonusAttemptOf: 1 when the old
      // code refunded its bonus), saved before the debit so its refund, if
      // any, uses the same attempt.
      if (!durableBonus && (application.bonusAttempt === undefined || application.bonusAttempt === null)) {
        const attempt = bonusAttemptOf(corporationID, pending);
        const { row } = load(corporationID, now());
        if (!row.pendingAcceptance) return refusal("PLAYER_CORP_APPLICATION_NOT_FOUND");
        row.pendingAcceptance = { ...row.pendingAcceptance, application: { ...row.pendingAcceptance.application, bonusAttempt: attempt } };
        const saved = save(row);
        if (!saved.success) return pendingRefusal(corporationID, pending, refusal("PLAYER_CORP_RECRUIT_WALLET_PENDING", { message: "attempt not saved" }));
        pending = row.pendingAcceptance;
        application = pending.application;
        // The legacy attempt must be durable before asking the wallet owner.
        if (!flushAcceptance()) {
          return pendingRefusal(corporationID, pending, { errorMsg: "PLAYER_CORP_JOIN_BONUS_INTENT_PENDING" });
        }
      }
      const paid = await debit(corporationID, pending.division, pending.bonus,
        `Join bonus: ${name} (${careerTitle(application.careerRole)})`, bonusCommandID(pending, "bonus"), application.characterID, durableBonus ? 1 : 0);
      if (paid.uncertain) return pendingRefusal(corporationID, pending, paid);
      if (!paid.success) {
        return abandon(corporationID, pending, paid.errorMsg, { noFunds: paid.errorMsg === "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW" });
      }
      const marked = savePending(corporationID, (current) => ({ ...current, steps: { ...current.steps, bonusPaid: true } }));
      if (!marked) return pendingRefusal(corporationID, pending, { errorMsg: "PLAYER_CORP_JOIN_BONUS_PROGRESS_PENDING" });
      pending = marked;
    }

    // an acceptance saved before ship orders may still carry a
    // starter purchase. Nothing is bought; the member orders its first ship.
    // One the corp already paid for, with no hull drawn, is refunded.
    if (pending.starter && pending.steps.starterPaid && !pending.steps.starterHull && !pending.steps.starterRefunded) {
      const refunded = await credit(corporationID, pending.division, pending.starter.price, "Starter hull refund", pending.key + ":starter-refund");
      if (!refunded.success) return pendingRefusal(corporationID, pending, { errorMsg: "PLAYER_CORP_RECRUIT_COMPLETION_PENDING" });
      pending = savePending(corporationID, (current) => ({ ...current, steps: { ...current.steps, starterRefunded: true } })) || pending;
    }
    const hulls = [];
    if (application.hull) hulls.push({ ...application.hull, source: HULL_SOURCE_BROUGHT });
    if (pending.steps.starterHull) hulls.push(pending.steps.starterHull);
    let added;
    try {
      added = members.addMember({
        corporationID,
        careerRole: application.careerRole,
        tier: application.tier,
        actorNumber: application.actorNumber,
        pilot: application.pilot,
        hulls,
      });
    } catch (error) {
      return pendingRefusal(corporationID, pending, { errorMsg: "PLAYER_CORP_MEMBER_WRITE_FAILED", data: { message: error.message } });
    }
    if (!added?.success && added?.errorMsg !== "PLAYER_CORP_MEMBER_EXISTS") {
      const errorMsg = added?.errorMsg || "PLAYER_CORP_MEMBER_WRITE_FAILED";
      // A failed save may have created the member. Hold the original debit
      // until that outcome is known. Pre-save refusals can refund it.
      return !added || (durableBonus && pending.steps.bonusPaid && !DEFINITE_JOIN_REFUSALS.has(errorMsg))
        ? pendingRefusal(corporationID, pending, { errorMsg })
        : abandon(corporationID, pending, errorMsg);
    }
    const member = added.data?.member;
    const characterID = toPositiveInt(application.characterID, 0);
    if (!characterID || member?.characterID !== characterID || member.corporationID !== corporationID ||
        member.actorNumber !== application.actorNumber) {
      return pendingRefusal(corporationID, pending, { errorMsg: "PLAYER_CORP_RECRUIT_MEMBER_IDENTITY_CONFLICT" });
    }
    if (pending.bonus > 0) {
      let credited;
      try {
        credited = members.postToWallet({ characterID, key: pending.key + ":bonus", amount: pending.bonus,
          reason: "Join bonus", retainJoinBonus: true, legacyJoinBonus: !durableBonus });
      } catch (error) {
        credited = { errorMsg: "PLAYER_CORP_JOIN_BONUS_CREDIT_PENDING", data: { message: error.message } };
      }
      if (!credited?.success || credited.data?.entry?.amount !== pending.bonus || !flushAcceptance()) {
        return pendingRefusal(corporationID, pending, {
          errorMsg: credited?.errorMsg || "PLAYER_CORP_JOIN_BONUS_CREDIT_PENDING",
          data: credited?.data,
        });
      }
    }
    const { row } = load(corporationID, now());
    const history = row.history;
    row.pendingAcceptance = null;
    remember(row, {
      applicationID: application.applicationID,
      name,
      careerRole: application.careerRole,
      tier: application.tier,
      outcome: "accepted",
      atMs: now(),
      bonus: pending.bonus,
      starterHull: pending.steps.starterHull ? pending.steps.starterHull.name : null,
      note: pending.starterNote || null,
    });
    const completed = save(row);
    if (!completed.success) return pendingRefusal(corporationID, pending, completed);
    if (!flushAcceptance()) {
      save({ ...row, history, pendingAcceptance: pending });
      return pendingRefusal(corporationID, pending, { errorMsg: "PLAYER_CORP_RECRUIT_COMPLETION_PENDING" });
    }
    // The outcome of an acceptance a payment hold or a restart left pending:
    // the log shows it settled under which key, and for which member.
    if (log) {
      log.info(`[PlayerCorpRecruitment] acceptance settled key=${pending.key} application=${application.applicationID} member=${characterID}`);
    }
    return {
      success: true,
      data: {
        applicationID: application.applicationID,
        characterID,
        name,
        careerRole: application.careerRole,
        tier: application.tier,
        bonus: pending.bonus,
        division: pending.division,
        broughtHull: application.hull ? application.hull.name : null,
        starterHull: pending.steps.starterHull ? pending.steps.starterHull.name : null,
        note: pending.starterNote || null,
      },
    };
  }

  // Finishes what a restart interrupted: an acceptance or a campaign payment.
  async function resumePending(corporationID) {
    if (inFlight.has(corporationID)) return null;
    const corporation = resolveCorporation(corporationID);
    if (!corporation) return null;
    inFlight.add(corporationID);
    try {
      const { row } = load(corporationID, now());
      for (const campaign of row.campaigns.filter((entry) => entry.status === "paying")) {
        await payCampaign(corporation, campaign.campaignID);
      }
      return row.pendingAcceptance ? await runAcceptance(corporation) : null;
    } finally {
      inFlight.delete(corporationID);
    }
  }

  // Dev: draws the given number of hours of applicants now, under the
  // current conditions.
  function pulse(request = {}) {
    const checked = requireCorporation(request, false);
    if (checked.error) return checked.error;
    const hours = Math.trunc(Number(request.hours) || 0);
    if (hours < 1 || hours > MAX_DEV_PULSE_HOURS) return refusal("PLAYER_CORP_RECRUIT_PULSE_INVALID", { max: MAX_DEV_PULSE_HOURS });
    const corporation = checked.corporation;
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    const nowMs = now();
    const row = touch(corporation, nowMs);
    const cap = memberCap(corporation);
    const { score } = reputation.evaluate(reputationContext(corporation, cap, nowMs));
    const conditions = conditionsAt(row, score, nowMs);
    const serial = toPositiveInt(row.devPulses, 0) + 1;
    row.devPulses = serial;
    const opened = [];
    for (let hour = 0; hour < hours; hour += 1) {
      const random = createRandom(`${corporationID}:dev:${serial}:${hour}`);
      for (const drawn of drawApplicants(row, conditions, random, 1)) {
        const application = openApplication(row, corporationID, drawn, nowMs);
        if (application) opened.push(application);
      }
    }
    const saved = save(row);
    if (!saved.success) return saved;
    return { success: true, data: { opened: opened.map(describeApplicationBrief) } };
  }

  function describeApplicationBrief(application) {
    return {
      applicationID: application.applicationID,
      name: applicantName(application),
      careerRole: application.careerRole,
      tier: application.tier,
    };
  }

  // ---- the hourly campaign sweep ----

  // Mails the CEO the open applications nobody has announced or seen yet.
  function announce(corporation, row, nowMs) {
    const seen = toPositiveInt(row.seenThroughSerial, 0);
    const fresh = row.applications.filter((application) => toPositiveInt(application.serial, 0) > seen);
    const ceoID = toPositiveInt(corporation.ceoID, 0);
    if (!fresh.length || !ceoID || !notifyCEO) return false;
    let sent;
    try {
      sent = notifyCEO({
        corporationID: toPositiveInt(corporation.corporationID, 0),
        ceoID,
        corporationName: String(corporation.corporationName || ""),
        applications: fresh.map((application) => ({
          ...describeApplicationBrief(application),
          careerTitle: careerTitle(application.careerRole),
          ask: Number(application.ask) || 0,
          expiresInSeconds: Math.max(0, Math.ceil((Number(application.expiresAtMs) - nowMs) / 1000)),
        })),
      });
    } catch (error) {
      sent = refusal("PLAYER_CORP_RECRUIT_NOTIFY_FAILED", { message: error.message });
    }
    if (!sent || sent.success !== true) {
      if (log) log.warn(`[PlayerCorpRecruitment] CEO not told corp=${corporation.corporationID}: ${sent && sent.errorMsg}`);
      return false;
    }
    row.seenThroughSerial = Math.max(...fresh.map((application) => toPositiveInt(application.serial, 0)));
    save(row);
    return true;
  }

  // Settles every corp with a paid campaign so its applicants are drawn while
  // still open, and tells each CEO about new ones.
  function sweep() {
    const nowMs = now();
    let settled = 0;
    let told = 0;
    for (const corporationID of [...swept]) {
      // The lookup sits inside the try so one corp's failure skips only that corp.
      try {
        const corporation = resolveCorporation(corporationID);
        if (!corporation) {
          swept.delete(corporationID);
          continue;
        }
        const row = touch(corporation, nowMs);
        settled += 1;
        if (announce(corporation, row, nowMs)) told += 1;
        if (!needsSweep(row, nowMs)) swept.delete(corporationID);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpRecruitment] sweep failed corp=${corporationID}: ${error.message}`);
      }
    }
    return { success: true, data: { settled, told, swept: swept.size } };
  }

  function scheduleSweep() {
    const nowMs = now();
    const delay = Math.floor(nowMs / PULSE_MS) * PULSE_MS + PULSE_MS + SWEEP_OFFSET_MS - nowMs;
    sweepTimer = setTimer(() => {
      sweepTimer = null;
      // A throw here must not end the hourly sweep for good.
      try {
        sweep();
      } catch (error) {
        if (log) log.warn(`[PlayerCorpRecruitment] sweep failed: ${(error && (error.stack || error.message)) || error}`);
      } finally {
        // stop() during the sweep finds no timer to clear, so it is honoured here.
        if (!stopped) scheduleSweep();
      }
    }, delay);
  }

  // Finds the corps with a paid campaign or a payment to retry (the one
  // whole-table read, at boot) and starts the hourly sweep.
  function start() {
    const nowMs = now();
    const rows = typeof store.listRecruitment === "function" ? store.listRecruitment() : [];
    for (const row of rows) {
      const corporationID = toPositiveInt(row && row.corporationID, 0);
      if (corporationID && Array.isArray(row.campaigns) && needsSweep(row, nowMs)) swept.add(corporationID);
    }
    stopped = false;
    if (!sweepTimer) scheduleSweep();
    return { success: true, data: { swept: swept.size } };
  }

  function stop() {
    stopped = true;
    if (sweepTimer) clearTimer(sweepTimer);
    sweepTimer = null;
  }

  // ---- the Recruitment tab ----

  function roleShares(weights) {
    const total = weights.reduce((sum, [, weight]) => sum + weight, 0) || 1;
    return Object.fromEntries(weights.map(([role, weight]) => [role, weight / total]));
  }

  function describe(request = {}) {
    const corporation = resolveCorporation(toPositiveInt(request.corporationID, 0));
    if (!corporation) return refusal("PLAYER_CORP_REQUIRED");
    const nowMs = now();
    const row = touch(corporation, nowMs);
    const isCEO = toPositiveInt(corporation.ceoID, 0) === toPositiveInt(request.characterID, 0);
    // The CEO has now seen every open application; the sweep mails none of them.
    const newest = toPositiveInt(row.nextApplicationSerial, 1) - 1;
    if (isCEO && toPositiveInt(row.seenThroughSerial, 0) < newest) {
      row.seenThroughSerial = newest;
      save(row);
    }
    const cap = memberCap(corporation);
    const standing = reputation.evaluate(reputationContext(corporation, cap, nowMs));
    const conditions = conditionsAt(row, standing.score, nowMs);
    const baseline = conditionsAt({ ...row, campaigns: [], joinBonuses: {} }, standing.score, nowMs);
    const shares = roleShares(conditions.weights);
    const baseShares = roleShares(baseline.weights);
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    const flies = (role, tier) => {
      const rung = rungOfStep(ladders.getLadder(role, corporationID), tier === "veteran" ? 1 : 0);
      return rung ? rung.label : null;
    };
    const division = toPositiveInt(row.division, WALLET_DIVISION_FIRST);
    // Read now, on every refresh: several players share a corp wallet.
    const divisionBalance = Number(corpWallet.getBalance(corporationID, division)) || 0;
    return {
      success: true,
      data: {
        isCEO,
        reputation: standing,
        applicationsPerDay: Math.round((conditions.rookiePerDay + conditions.veteranPerDay) * 10) / 10,
        veteranShare: Math.round(conditions.veteranPerDay / Math.max(1e-9, conditions.rookiePerDay + conditions.veteranPerDay) * 1000) / 1000,
        cap,
        ...walletDivision(division),
        divisionBalance,
        careers: CAREER_ROLES.map((role) => ({
          role,
          title: careerTitle(role),
          share: Math.round(shares[role] * 1000) / 1000,
          baseShare: Math.round(baseShares[role] * 1000) / 1000,
          targeted: conditions.targeted.has(role),
          joinBonus: Math.max(0, roundIsk(row.joinBonuses[role])),
          // The share of this career's asks the bonus covers, and the bonus
          // past which it covers every ask and pulls no harder.
          bonusCoverage: Math.round(conditions.coverage[role] * 1000) / 1000,
          bonusCoversAllAt: ROOKIE_ASK[role] * VETERAN_ASK_MULTIPLIER * ASK_SPREAD_MAX,
          rookieAsk: ROOKIE_ASK[role],
          veteranAsk: ROOKIE_ASK[role] * VETERAN_ASK_MULTIPLIER,
          starterHull: starterHullFor(role, corporationID),
        })),
        starterProgram: Boolean(row.starterProgram),
        campaignPrices: { generalPerDay: GENERAL_COST_PER_DAY, targetedPerDay: TARGETED_COST_PER_DAY, maxDays: MAX_CAMPAIGN_DAYS },
        campaigns: [...row.campaigns].reverse().map((campaign) => ({
          campaignID: campaign.campaignID,
          kind: campaign.kind,
          careerRole: campaign.careerRole,
          label: campaignLabel(campaign),
          status: campaign.status === "paying" ? "paying" : (Number(campaign.endsAtMs) > nowMs ? "active" : "ended"),
          days: campaign.days,
          cost: campaign.cost,
          endsInSeconds: campaign.endsAtMs ? Math.max(0, Math.ceil((Number(campaign.endsAtMs) - nowMs) / 1000)) : null,
          endedSecondsAgo: campaign.endsAtMs && Number(campaign.endsAtMs) <= nowMs
            ? Math.floor((nowMs - Number(campaign.endsAtMs)) / 1000) : null,
          progress: campaign.startedAtMs && campaign.endsAtMs
            ? Math.max(0, Math.min(1, (nowMs - Number(campaign.startedAtMs)) / (Number(campaign.endsAtMs) - Number(campaign.startedAtMs))))
            : 0,
        })),
        applications: [...row.applications]
          .sort((left, right) => Number(left.expiresAtMs) - Number(right.expiresAtMs))
          .map((application) => {
            const offered = Math.max(0, roundIsk(row.joinBonuses[application.careerRole]));
            // What accepting takes from the division, once the bonus covers
            // the ask (raising it to the ask costs no more than the ask).
            const cost = hireCost(application);
            return {
              applicationID: application.applicationID,
              characterID: application.characterID,
              name: applicantName(application),
              careerRole: application.careerRole,
              careerTitle: careerTitle(application.careerRole),
              tier: application.tier,
              skillPoints: application.skillPoints,
              flies: flies(application.careerRole, application.tier),
              hull: application.hull ? application.hull.name : null,
              ask: Number(application.ask) || 0,
              offered,
              meetsAsk: offered >= (Number(application.ask) || 0),
              cost,
              affordable: cost <= 0 || divisionBalance >= cost,
              starterHull: row.starterProgram && application.tier === "rookie"
                ? (starterHullFor(application.careerRole, corporationID) || {}).name || null
                : null,
              expiresInSeconds: Math.max(0, Math.ceil((Number(application.expiresAtMs) - nowMs) / 1000)),
            };
          }),
        pending: row.pendingAcceptance
          ? { applicationID: row.pendingAcceptance.application.applicationID, name: applicantName(row.pendingAcceptance.application) }
          : null,
        history: [...row.history].reverse().slice(0, 10).map((entry) => ({
          ...entry,
          careerTitle: careerTitle(entry.careerRole),
          secondsAgo: Math.max(0, Math.floor((nowMs - Number(entry.atMs)) / 1000)),
        })),
      },
    };
  }

  return Object.freeze({
    accept,
    describe,
    memberCap: (corporationID) => {
      const corporation = resolveCorporation(toPositiveInt(corporationID, 0));
      return corporation ? memberCap(corporation) : null;
    },
    pulse,
    reject,
    resumePending,
    setDivision,
    setJoinBonus,
    setStarterProgram,
    start,
    startCampaign,
    stop,
    sweep,
  });
}

function escapeMailText(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// The EVE mail that tells a CEO about new applicants: a title and an HTML body.
function buildApplicantMail(notice = {}) {
  const applications = Array.isArray(notice.applications) ? notice.applications : [];
  const count = applications.length;
  const title = `${count} new applicant${count === 1 ? "" : "s"} to ${notice.corporationName || "your corporation"}`;
  const lines = applications.map((application) => {
    const hours = Math.max(1, Math.floor((Number(application.expiresInSeconds) || 0) / 3600));
    const ask = Number(application.ask) > 0
      ? `asks a ${(Number(application.ask) / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 1 })}M ISK join bonus`
      : "asks no join bonus";
    return `${escapeMailText(application.name)}: ${application.tier} ${escapeMailText(application.careerTitle || application.careerRole)}, ` +
      `${ask}, withdraws in ${hours}h`;
  });
  const body = [
    `${count === 1 ? "A pilot has" : `${count} pilots have`} applied to join.`,
    "",
    ...lines,
    "",
    "Accept or reject them in LU Command, Corp window, Recruitment tab. Applications close after 24 hours.",
  ].join("<br>");
  return { title, body };
}

module.exports = {
  APPLICATION_TTL_MS,
  BASE_ROLE_WEIGHTS,
  GENERAL_COST_PER_DAY,
  MAX_OPEN_APPLICATIONS,
  MEMBER_BONUS_ATTRIBUTE_ID,
  MEMBER_CAP_SKILLS,
  PULSE_MS,
  ROOKIE_ASK,
  TARGETED_COST_PER_DAY,
  buildApplicantMail,
  createRandom,
  createRecruitment,
};
