"use strict";

const { bySubFirst } = require("../careers/subFirst");
const { canTakeWork } = require("../members/memberSchedule");

// Industrialists run R&D agents for the corp (step 2 phase 7, chosen
// on 2026-11-09). An industrialist with Science V starts research with
// the nearest research agent that accepts it, through raw eve.js's own
// research runtime: raw checks standings, skills and project limits and
// accrues research points over time. When 100 points are there, the member
// buys datacores at the HQ (100 RP and 10,000 ISK each from its own wallet,
// as raw charges a player), then puts them into the corp's Industry division.
// They wait there for invention: the trader sells only what the corp's
// invention plans do not use (step 3), holding when the best bid is under
// the 30-day low.
//
// Members have no agent standings (raw reads 0 and refuses writes for
// synthetic pilots), so in practice only level 1 agents accept them.
//
// Raw keys each datacore purchase itself (a purchase sequence and pending
// purchase receipt), and the move into the corp hangar is a keyed item
// transfer, so a restart repeats nothing. Only datacores bought for the corp
// are handed in (counted per member and type); ones the member had already
// stay its own. A restart between raw's purchase and that count leaves that
// purchase with the member.

const SCIENCE = 3402;
const DATACORE_RP = 100;
const DATACORE_ISK = 10000;
const MAX_PER_PURCHASE = 10;
const AGENT_CACHE_MS = 60 * 60 * 1000;
const HANGAR_FLAG = 4;
const MAX_LOG = 5;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createResearch(deps = {}) {
  const { research, agents, jumps, readMembers, walletBalance, hqOf, industryFlag, memberStacks, transferItem, repo, table } = deps;
  for (const [name, value] of Object.entries({ research, agents, jumps, readMembers, walletBalance, hqOf, industryFlag, memberStacks, transferItem, repo, table })) {
    if (!value) throw new TypeError(`createResearch requires ${name}`);
  }
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // member schedules (lib/members/memberSchedule); optional. An
  // offline member, or one on a break, starts no research pass.
  const memberSchedule = deps.schedule || null;
  const typeName = typeof deps.typeName === "function" ? deps.typeName : (typeID) => `type ${typeID}`;
  const agentName = typeof deps.agentName === "function" ? deps.agentName : (agent) => `agent ${agent.agentID}`;
  // lib/jobs/surplusSales sellProducts; without it datacores stay in Industry.
  const sell = typeof deps.sell === "function" ? deps.sell : null;
  const listIndustryStacks = typeof deps.listIndustryStacks === "function" ? deps.listIndustryStacks : () => [];
  // Step 3: { [typeID]: quantity } the corp's invention plans use; that many
  // stay in the Industry division and only the rest is sold.
  const inventionKeeps = typeof deps.inventionKeeps === "function" ? deps.inventionKeeps : () => ({});
  const nearestCache = new Map(); // solarSystemID -> { atMs, agents }

  function warn(message) {
    if (log) log.warn(`[research] ${message}`);
  }

  // Research agents by distance from the HQ system, nearest first.
  function agentsNear(solarSystemID) {
    const cached = nearestCache.get(solarSystemID);
    if (cached && now() - cached.atMs < AGENT_CACHE_MS) return cached.agents;
    const list = (agents.listResearchAgents() || [])
      .map((agent) => ({ agent, jumps: jumps(solarSystemID, agent.solarSystemID) }))
      .filter((entry) => Number.isFinite(entry.jumps) && entry.jumps < 1000)
      .sort((a, b) => a.jumps - b.jumps || a.agent.agentID - b.agent.agentID)
      .map((entry) => entry.agent);
    nearestCache.set(solarSystemID, { atMs: now(), agents: list });
    return list;
  }

  // The nearest agent that accepts the member, and the field to research:
  // one it is qualified for that gives datacores.
  function pickAgent(memberID, solarSystemID) {
    for (const agent of agentsNear(solarSystemID)) {
      if (research.getStartResearchRefusal(memberID, agent)) continue;
      const field = (research.listQualifyingFields(memberID, agent) || [])
        .find((skillTypeID) => toPositiveInt(research.getDatacoreTypeIDForField(skillTypeID), 0));
      if (field) return { agent, field };
    }
    return null;
  }

  function note(corpID, line) {
    const path = `/researchLog/${corpID}`;
    const result = repo.read(table, path);
    const lines = ((result && result.success && result.data) || {}).lines || [];
    lines.unshift({ ...line, atMs: now() });
    repo.write(table, path, { lines: lines.slice(0, MAX_LOG) });
  }

  // Datacores bought for the corp and not yet handed in, per member and type:
  // /researchOwed/<corp>/<member> = { [typeID]: quantity }. Only these go to
  // the corp; datacores the member had before stay its own.
  const owedPath = (corpID, memberID) => `/researchOwed/${corpID}/${memberID}`;
  function owedOf(corpID, memberID) {
    const result = repo.read(table, owedPath(corpID, memberID));
    return { ...((result && result.success && result.data) || {}) };
  }
  function addOwed(corpID, memberID, typeID, delta) {
    const owed = owedOf(corpID, memberID);
    const next = Math.max(0, (toPositiveInt(owed[typeID], 0)) + delta);
    if (next > 0) owed[typeID] = next;
    else delete owed[typeID];
    repo.write(table, owedPath(corpID, memberID), owed);
  }

  // Datacores the member bought for the corp go from its hangar at the HQ
  // into the corp's Industry division, then the trader sells them.
  async function deposit(corpID, memberID, hq) {
    const flagID = industryFlag(corpID);
    for (const item of memberStacks(memberID, hq.stationID) || []) {
      const typeID = toPositiveInt(item.typeID, 0);
      const owed = toPositiveInt(owedOf(corpID, memberID)[typeID], 0);
      if (!owed || toPositiveInt(item.flagID, 0) !== HANGAR_FLAG) continue;
      const quantity = Math.min(owed, toPositiveInt(item.stacksize !== undefined ? item.stacksize : item.quantity, 0));
      if (!quantity) continue;
      const moved = transferItem({
        itemID: item.itemID, ownerID: corpID, locationID: hq.officeLocationID, flagID, quantity,
        key: `dcrnd:${memberID}:${item.itemID}:${quantity}`,
      });
      if (!moved || moved.success !== true) {
        warn(`corp=${corpID} member=${memberID} datacores ${item.itemID} not handed in: ${(moved && moved.errorMsg) || "unknown"}`);
        continue;
      }
      addOwed(corpID, memberID, typeID, -quantity);
      note(corpID, { memberID, typeID, name: typeName(typeID), quantity, what: "handed in" });
      if (sell) {
        try {
          const stacks = listIndustryStacks(corpID) || [];
          const keep = toPositiveInt((inventionKeeps(corpID) || {})[typeID], 0);
          const have = stacks.filter((entry) => toPositiveInt(entry.typeID, 0) === typeID && Number(entry.singleton) !== 1)
            .reduce((sum, entry) => sum + toPositiveInt(entry.stacksize !== undefined ? entry.stacksize : entry.quantity, 0), 0);
          const spare = keep ? Math.min(quantity, Math.max(0, have - keep)) : quantity;
          if (spare > 0) await sell({ corporationID: corpID, key: `rnd:${memberID}:${item.itemID}:${quantity}`, typeID, quantity: spare, stacks });
        } catch (error) {
          warn(`corp=${corpID} datacores ${typeID} not sold: ${error.message}`);
        }
      }
    }
  }

  async function work(corpID, member, hq) {
    const memberID = member.memberID;
    let projects = research.listProjects(memberID) || [];
    if (!projects.length) {
      const picked = pickAgent(memberID, hq.solarSystemID);
      if (!picked) return;
      const started = research.startResearch(memberID, picked.agent, picked.field);
      if (!started || started.success !== true) {
        warn(`corp=${corpID} member=${memberID} research refused by ${picked.agent.agentID}: ${(started && started.agentSaysLabel) || "unknown"}`);
        return;
      }
      note(corpID, { memberID, typeID: picked.field, name: typeName(picked.field), agent: agentName(picked.agent), what: "started" });
      projects = research.listProjects(memberID) || [];
    }
    for (const project of projects) {
      const datacore = toPositiveInt(research.getDatacoreTypeIDForField(project.skillTypeID), 0);
      if (!datacore || project.pendingPurchase) continue;
      const points = Number(research.getAccruedPoints(project)) || 0;
      const affordable = Math.floor((Number(walletBalance(memberID)) || 0) / DATACORE_ISK);
      const quantity = Math.min(Math.floor(points / DATACORE_RP), affordable, MAX_PER_PURCHASE);
      if (quantity < 1) continue;
      const agent = agents.getAgentByID(project.agentID);
      if (!agent) continue;
      const bought = await research.buyDatacores(memberID, agent, quantity, hq.stationID);
      if (!bought || bought.success !== true) {
        warn(`corp=${corpID} member=${memberID} datacores refused: ${(bought && (bought.errorMsg || bought.agentSaysLabel)) || "unknown"}`);
        continue;
      }
      addOwed(corpID, memberID, datacore, toPositiveInt(bought.quantity, quantity));
    }
    await deposit(corpID, memberID, hq);
  }

  // One pass for a corp. Never throws.
  async function tick(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return;
    try {
      const hq = hqOf(corpID);
      if (!hq || !hq.stationID || !hq.officeLocationID) return;
      // Scientists (the sub) first (lib/careers/subFirst).
      for (const member of bySubFirst(readMembers(corpID) || [], "scientist")) {
        if (member.career !== "industrialist" || (Number(member.skills && member.skills[SCIENCE]) || 0) < 5) continue;
        if (!canTakeWork(memberSchedule, member.memberID, now())) continue;
        try {
          await work(corpID, member, hq);
        } catch (error) {
          warn(`corp=${corpID} member=${member.memberID} research pass failed: ${error.message}`);
        }
      }
    } catch (error) {
      warn(`corp=${corpID} research pass failed: ${error.message}`);
    }
  }

  // For the Plans page: who researches what, and the latest events.
  function describe(corporationID, memberIDs = []) {
    const corpID = toPositiveInt(corporationID, 0);
    const projects = [];
    for (const memberID of memberIDs) {
      for (const project of research.listProjects(memberID) || []) {
        const agent = agents.getAgentByID(project.agentID);
        projects.push({
          memberID, field: typeName(project.skillTypeID), agent: agent ? agentName(agent) : `agent ${project.agentID}`,
          points: Math.floor(Number(research.getAccruedPoints(project)) || 0),
        });
      }
    }
    const result = repo.read(table, `/researchLog/${corpID}`);
    return { projects, recent: ((result && result.success && result.data) || {}).lines || [] };
  }

  return Object.freeze({ describe, tick });
}

module.exports = { DATACORE_ISK, DATACORE_RP, SCIENCE, createResearch };
