"use strict";

// Mission builder v1 (#565): which generated mission an agent offers, without storing anything.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 2.2.
//
//   - each agent has a menu of the day: the top `size` eligible missions by hash(agent, day, mission),
//     so the agent's jobs stay the same all day and change the next day;
//   - each pilot gets one entry of that menu by hash(pilot, agent, day, n), where n counts the offers this
//     process made for that pilot and agent (so the next offer after a decline or completion differs);
//   - a share roll decides whether this offer is LU at all (else the stock pick runs).
// Combat (22 Nov 2026) uses a larger menu (luMissionsCombatMenuSize) and pickFromMenuAvoiding, so a pilot is not
// offered the same few missions again and again.
// Pure integer hashing (FNV-1a 32-bit over the parts joined by "|"): the same inputs give the same pick
// in every process and after every restart. The caller passes the day from the world clock (simNow).

const DAY_MS = 86400000;

function hash32(...parts) {
  const text = parts.map((part) => String(part)).join("|");
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function dayIndex(nowMs) {
  return Math.floor(Number(nowMs) / DAY_MS);
}

// `bias`, when given, maps a candidate to a score bonus (0 to 2^32): a favoured candidate starts ahead in the
// daily draw but never excludes the others (global missions favour the agent's own pirate).
function dailyMenu({ agentID, day, candidates, size = 3, bias = null }) {
  return [...(candidates || [])]
    .map((id) => ({ id, score: hash32("menu", agentID, day, id) + (bias ? Number(bias(id)) || 0 : 0) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, Math.max(0, size))
    .map((entry) => entry.id);
}

function pickFromMenu({ menu, characterID, agentID, day, n = 0 }) {
  if (!menu || menu.length === 0) return null;
  return menu[hash32("pick", characterID, agentID, day, n) % menu.length];
}

// Combat mix fix (owner order item 7, 22 Nov 2026): like pickFromMenu, but avoids what this pilot was offered lately
// at this agent. `recent` lists the last missions offered, oldest first; `baseOf(id)` names a mission's site layout
// (the jobs of one base share rooms, waves and decor), and the layouts of the last `avoidBases` offers count as seen
// too. Walks the menu from the hashed start and takes the first entry of the best tier:
//   1. a new mission on a layout not among the last `avoidBases` offers;
//   2. a new mission on a layout other than the last offer's;
//   3. any layout other than the last offer's (the one offered longest ago first);
//   4. a new mission;
//   5. the one offered longest ago.
// Deterministic: the same menu, inputs and `recent` give the same pick.
function pickFromMenuAvoiding({ menu, characterID, agentID, day, n = 0, recent = [], baseOf = null, avoidBases = 2 }) {
  if (!menu || menu.length === 0) return null;
  const start = hash32("pick", characterID, agentID, day, n) % menu.length;
  const base = typeof baseOf === "function" ? baseOf : () => null;
  const lastBases = recent.slice(-Math.max(0, avoidBases)).map(base).filter((key) => key != null);
  const lastBase = recent.length > 0 ? base(recent[recent.length - 1]) : null;
  const best = [null, null, null, null, null];
  const bestAge = [Infinity, Infinity, Infinity, Infinity, Infinity];
  for (let step = 0; step < menu.length; step += 1) {
    const id = menu[(start + step) % menu.length];
    const at = recent.indexOf(id); // -1 = new; else lower = offered longer ago
    const key = base(id);
    const otherThanLast = key == null || key !== lastBase;
    const tiers = [];
    if (at < 0 && (key == null || !lastBases.includes(key))) tiers.push(0);
    if (at < 0 && otherThanLast) tiers.push(1);
    if (otherThanLast) tiers.push(2);
    if (at < 0) tiers.push(3);
    tiers.push(4);
    for (const tier of tiers) {
      // New missions keep walking order (first found wins); seen ones prefer the one offered longest ago.
      const age = at < 0 ? -1 : at;
      if (best[tier] === null || age < bestAge[tier]) {
        best[tier] = id;
        bestAge[tier] = age;
      }
    }
  }
  return best.find((id) => id !== null);
}

function shareRoll({ characterID, agentID, day, n = 0, percent }) {
  const share = Math.max(0, Math.min(100, Number(percent) || 0));
  return hash32("share", characterID, agentID, day, n) % 100 < share;
}

// Offers made per pilot+agent in this process. Bounded: the oldest pair is dropped first (it then simply
// counts from 0 again, which only repeats a pick).
function createOfferCounter({ max = 10000 } = {}) {
  const counts = new Map();
  function next(characterID, agentID) {
    const key = `${characterID}:${agentID}`;
    const n = counts.get(key) || 0;
    counts.delete(key);
    counts.set(key, n + 1);
    while (counts.size > max) counts.delete(counts.keys().next().value);
    return n;
  }
  return { next, size: () => counts.size };
}

// Per pilot+agent in this process (combat mix fix, 22 Nov 2026): the offer count n (as createOfferCounter) and the last
// `keep` missions offered, oldest first, in ONE bounded map: the oldest pair is dropped first. A pair not in the map
// (after a restart) is filled from the save (C25): `past` = { history (newest first), lastMissionID, sequence } of this
// pilot, `known(contentID)` = the ID to remember, or null when the mission is not this generator's.
function createOfferMemory({ keep = 4, max = 10000 } = {}) {
  const pairs = new Map();
  function touch(key) {
    const entry = pairs.get(key) || { n: 0, recent: [] };
    pairs.delete(key);
    pairs.set(key, entry);
    while (pairs.size > max) pairs.delete(pairs.keys().next().value);
    return entry;
  }
  function seed(agentID, past, known) {
    const map = (id) => (id ? known(Number(id)) : null);
    const recent = [];
    for (const row of past.history || []) { // newest first
      if (recent.length >= keep) break;
      const id = row && Number(row.agentID) === Number(agentID) ? map(row.contentID) : null;
      if (id != null && !recent.includes(id)) recent.unshift(id);
    }
    const last = recent.length === 0 ? map(past.lastMissionID) : null;
    if (last != null) recent.push(last);
    // The sequence is saved and rises with every new mission, so the pick does not replay the day from 0.
    return { n: Number(past.sequence) || 0, recent };
  }
  // Counts this offer and returns its n and the missions offered before it (a copy).
  function next(characterID, agentID, past = null, known = (id) => id) {
    const key = `${characterID}:${agentID}`;
    if (past && !pairs.has(key)) pairs.set(key, seed(agentID, past, known));
    const entry = touch(key);
    const n = entry.n;
    entry.n += 1;
    return { n, recent: [...entry.recent] };
  }
  function record(characterID, agentID, id) {
    const entry = touch(`${characterID}:${agentID}`);
    entry.recent = entry.recent.filter((value) => value !== id);
    entry.recent.push(id);
    while (entry.recent.length > keep) entry.recent.shift();
  }
  function recentOf(characterID, agentID) {
    const entry = pairs.get(`${characterID}:${agentID}`);
    return entry ? [...entry.recent] : [];
  }
  return { next, record, recentOf, size: () => pairs.size };
}

module.exports = { DAY_MS, hash32, dayIndex, dailyMenu, pickFromMenu, pickFromMenuAvoiding, shareRoll,
  createOfferCounter, createOfferMemory };
