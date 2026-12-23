"use strict";

// Idle mining for player corporation members: one trip per settlement window
// to a belt near home, or to an ore anomaly when the window's share lands
// there (livingUniverseOreAnomalyMiningPercent, as the NPC ore trips use),
// with the same off-grid yield maths LU's own miners use
// (miningOffGridCycle: real module snapshots from the member's fit and trained
// skills, waste and crit rolls, the hold and the roid as limits), against the
// persisted roids, which the trip really depletes.
//
// A window is planned, then committed. The plan is pure: the caller saves its
// allocations before the commit, and the commit is one virtual-mining
// transaction keyed by the window, so a restart replays the same transaction
// rather than mining twice. A system somebody is in (a loaded scene with
// sessions) is never mined off grid; the member picks another belt.

// One deterministic draw a window picks belts or an ore anomaly first, as the
// NPC picker's own hash does (oreAnomalyMining.unit); never from the yield RNG.
const { unit: windowUnit } = require("../oreAnomalyMining");

const DEFAULT_JUMP_RANGE = 1;
// Undock, warp to the belt and back, and dock: a few minutes a trip, plus a
// gate each way per jump.
const TRIP_BASE_MS = 3 * 60 * 1000;
const TRIP_PER_JUMP_MS = 2 * 60 * 1000;
// Belts a window looks at before it gives up: each look reads one system's
// persisted roids. A belt known to be mined out is skipped and is not a look.
const MAX_BELT_LOOKS = 4;
// How long a system's mined-out belts stay remembered. Belts refill only at
// server start; a belt's moon rocks renew daily, and a renewed belt is seen
// again within this time.
const EMPTY_BELT_MEMO_MS = 60 * 60 * 1000;
// Once a window has checked this many belts (one check builds the belt's
// authored roids, about 2 ms) it learns about no further system. Windows share
// what was learned, so the next one goes on from there.
const MAX_BELT_CHECKS_PER_WINDOW = 24;
// Belt summaries kept for the ranking, oldest dropped first, and the belts one
// plan may newly summarise (about 1 ms each).
const MAX_NEW_SUMMARIES = 3;
const MAX_BELT_SUMMARIES = 8192;
const MAX_CYCLES_PER_WINDOW = 240;
const RETRYABLE_COMMIT_ERRORS = new Set(["SYSTEM_BUSY", "PERSISTENCE_FAILED", "PERSISTENCE_WRITE_FAILED"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// The default site score (C31/C36): ISK per m3 for the rare and moon ores, 0
// for ordinary ore, so only rare ore moves a miner off its usual pick. One
// score a rare ore group, the best of the given types in it: the price table
// has placeholder prices for richer grades, which would rank the best rocks
// last.
function rareOreScore({ typeIDs, groupOf, valuePerM3 }) {
  let rare = null;
  return (typeID) => {
    if (!rare) {
      rare = new Map();
      for (const id of typeIDs) {
        const group = groupOf(id);
        if (group) rare.set(group, [...(rare.get(group) || []), id]);
      }
    }
    const ids = rare.get(groupOf(typeID));
    return ids ? Math.max(0, ...ids.map((id) => Number(valuePerM3(id)) || 0)) : 0;
  };
}

function createIdleMining(deps = {}) {
  const { offGrid, miningState, belts, neighbours, skillMap, holdCapacityM3 } = deps;
  for (const [name, value] of Object.entries({ offGrid, miningState, belts, neighbours, skillMap, holdCapacityM3 })) {
    if (!value) throw new TypeError(`createIdleMining requires ${name}`);
  }
  // Ore anomalies (owner 2 Dec): optional; without this dep every trip works
  // belts as before. list(systemID) -> [{ siteID, site }] usable sites only,
  // seed(systemID, site) writes one site's rocks to the persisted table.
  const oreAnomalies = deps.oreAnomalies &&
    typeof deps.oreAnomalies.list === "function" &&
    typeof deps.oreAnomalies.seed === "function"
    ? deps.oreAnomalies
    : null;
  const getScene = typeof deps.getScene === "function" ? deps.getScene : () => null;
  const orderMineables = typeof deps.orderMineables === "function" ? deps.orderMineables : (list) => list;
  const jumpRange = Math.max(0, Math.trunc(Number(deps.jumpRange ?? DEFAULT_JUMP_RANGE)));
  // The share of a player's yield a member gets (playerCorpFieldWork's
  // MEMBER_EFFICIENCY in the server); 1 is the full stock yield.
  const efficiency = Math.max(0, Math.min(1, Number(deps.efficiency ?? 1)));
  const isResourceAvailable = typeof deps.isResourceAvailable === "function" ? deps.isResourceAvailable : () => true;
  const log = deps.log || null;
  // Site ranking (C31, belts C36): scoreOf(typeID, request) -> worth of one m3
  // of an ore. Without it sites are tried nearest first, as before. The one
  // ranking: a later target (C26) changes the score, not the sort.
  const scoreOf = typeof deps.scoreOf === "function" ? deps.scoreOf : null;
  // Owner 22 Dec: in high-sec a scored ore counts only when it is worth at
  // least the plain ore it replaces (oreValue(typeID) -> ISK per m3).
  const isHighSec = typeof deps.isHighSec === "function" ? deps.isHighSec : () => false;
  const oreValue = typeof deps.oreValue === "function" ? deps.oreValue : () => 0;
  const loggedPicks = new Set();

  // systemID -> { atMs, empty: Set(beltID) }: the belts known to be mined out,
  // shared by every member of every corp. One entry a system at most, replaced
  // when it is older than EMPTY_BELT_MEMO_MS; gone with the process, as the
  // belts' depletion is (both start again at boot).
  const minedOut = new Map();

  function beltIDsOf(systemID) {
    return (belts(systemID) || [])
      .map((belt) => toPositiveInt(belt && (belt.itemID ?? belt.beltID), 0))
      .filter(Boolean)
      .sort((left, right) => left - right);
  }

  // Where a window worked, for the member row only ("Tanoo I - Asteroid Belt 1"):
  // the name never takes part in the site draw.
  function beltNamesOf(systemID) {
    const names = {};
    for (const belt of belts(systemID) || []) {
      const beltID = toPositiveInt(belt && (belt.itemID ?? belt.beltID), 0);
      const name = String((belt && (belt.itemName || belt.name)) || "").trim();
      if (beltID && name) names[beltID] = name;
    }
    return names;
  }

  // An ore anomaly's label ("Asteroid Belt Remnants"), as its site list draws it.
  function siteLabelOf(site) {
    const anchor = site && site.anchor;
    const label = anchor && (anchor.itemName || anchor.slimName);
    return label ? String(label) : null;
  }

  // The belts of a system that have ore rows, none of them with ore to take.
  function scanSpentBelts(systemID) {
    const withOre = new Set();
    const withLeft = new Set();
    for (const state of Object.values(miningState.readPersistedSystemEntities(systemID) || {})) {
      if (!state || String(state.yieldKind || "").trim().toLowerCase() !== "ore") continue;
      const beltID = toPositiveInt(state.beltID, 0);
      if (!beltID) continue;
      withOre.add(beltID);
      if (toPositiveInt(state.remainingQuantity, 0) > 0 && isResourceAvailable(systemID, state)) withLeft.add(beltID);
    }
    return new Set([...withOre].filter((beltID) => !withLeft.has(beltID)));
  }

  // The belts of a system that are mined out. A belt with no rows is not
  // generated yet, so it is never in the set. A loaded scene saves a roid only
  // once somebody mines it, so a belt whose rows are all spent is a suspect:
  // its other roids may have no row yet. The suspects are seeded once, the rows
  // read again if that added any, and only the belts still all spent count.
  // Empty (no belt known) when the rows cannot be read or the suspects cannot
  // be seeded: the listing then decides, as it does without this.
  function minedOutBelts(systemID, beltIDs, nowMs, budget) {
    if (typeof miningState.readPersistedSystemEntities !== "function" ||
      typeof miningState.ensurePersistedAsteroidBaselines !== "function") return new Set();
    try {
      const spent = scanSpentBelts(systemID);
      const suspects = beltIDs.filter((beltID) => spent.has(beltID));
      if (suspects.length === 0) return new Set();
      budget.checks += suspects.length;
      const seeded = miningState.ensurePersistedAsteroidBaselines(systemID, { beltIDs: suspects, nowMs });
      if (!seeded || seeded.success !== true) return new Set();
      const still = Number(seeded.data && seeded.data.seededCount) > 0 ? scanSpentBelts(systemID) : spent;
      return new Set(suspects.filter((beltID) => still.has(beltID)));
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] mined-out belts of system ${systemID} unreadable: ${error.message}`);
      return new Set();
    }
  }

  function freshMinedOut(systemID, nowMs) {
    const entry = minedOut.get(systemID);
    return entry && nowMs >= entry.atMs && nowMs - entry.atMs < EMPTY_BELT_MEMO_MS ? entry : null;
  }

  // Whether a belt is known to be mined out. Learns about its system once when
  // nothing fresh is remembered and the window's budget allows.
  function knownMinedOut(systemID, beltID, nowMs, budget) {
    let entry = freshMinedOut(systemID, nowMs);
    if (!entry) {
      if (budget.checks >= MAX_BELT_CHECKS_PER_WINDOW) return false;
      entry = { atMs: nowMs, empty: minedOutBelts(systemID, beltIDsOf(systemID), nowMs, budget) };
      minedOut.set(systemID, entry);
    }
    return entry.empty.has(beltID);
  }

  // A belt whose listing came back empty, mined out since its system was
  // learned about. The listing is also empty when the belt could not be
  // seeded, so it gets the same check before it is remembered.
  function noteEmptyListing(systemID, beltID, nowMs, budget) {
    const entry = freshMinedOut(systemID, nowMs);
    if (entry && minedOutBelts(systemID, [beltID], nowMs, budget).has(beltID)) entry.empty.add(beltID);
  }

  // A system somebody is in: its roids live in the scene, not the table.
  function sceneOccupied(systemID) {
    const scene = getScene(systemID);
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  // Home first, then each ring of neighbours out to the jump range, each ring
  // by system ID.
  function systemsInRange(homeSystemID, range = jumpRange) {
    const home = toPositiveInt(homeSystemID, 0);
    if (!home) return [];
    const seen = new Map([[home, 0]]);
    let ring = [home];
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
      ring = next.sort((left, right) => left - right);
    }
    return [...seen].map(([systemID, jumps]) => ({ systemID, jumps }))
      .sort((left, right) => left.jumps - right.jumps || left.systemID - right.systemID);
  }

  // The belts a member tries this window: every belt in range, nearest
  // systems first, rotated by member and window so a corp's miners spread out
  // and a member does not strip one belt to the last rock.
  function candidateBelts(homeSystemID, spread, range = jumpRange, preferBeltID = 0, allowSystem = null) {
    const list = [];
    for (const { systemID, jumps } of systemsInRange(homeSystemID, range)) {
      // A member works inside its base's area: systems it refuses are skipped.
      if (allowSystem && !allowSystem(systemID)) continue;
      const ids = beltIDsOf(systemID);
      if (ids.length === 0) continue;
      const names = beltNamesOf(systemID);
      const offset = Math.abs(Math.trunc(spread)) % ids.length;
      for (const beltID of [...ids.slice(offset), ...ids.slice(0, offset)]) {
        list.push({ systemID, beltID, jumps, ...(names[beltID] ? { siteName: names[beltID] } : {}) });
      }
    }
    // An op's staging belt is tried first.
    const preferred = toPositiveInt(preferBeltID, 0);
    if (preferred) {
      const index = list.findIndex((entry) => entry.beltID === preferred);
      if (index > 0) list.unshift(...list.splice(index, 1));
    }
    return list;
  }

  // The ore anomalies a member tries this window: every usable site in range,
  // nearest systems first, rotated by member and window as belts are. Each is
  // a candidate shaped like a belt, its beltID being the site's anchor ID,
  // which is also the beltID its persisted rocks carry. One site list a system
  // a minute: a thousand members' windows see the same anomalies, and their
  // depletion is read from the persisted rows anyway.
  const ANOMALY_LIST_TTL_MS = 60 * 1000;
  const anomalyLists = new Map();

  function usableAnomaliesOf(systemID, nowMs) {
    const cached = anomalyLists.get(systemID);
    if (cached && nowMs >= cached.atMs && nowMs - cached.atMs < ANOMALY_LIST_TTL_MS) return cached;
    let sites = [];
    try {
      sites = oreAnomalies.list(systemID) || [];
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] ore anomalies of system ${systemID} unreadable: ${error.message}`);
      sites = [];
    }
    const usable = (Array.isArray(sites) ? sites : []);
    // A bounded memo: the site objects carry their rocks, and a corp network
    // can reach many systems over a long run.
    if (anomalyLists.size >= 512) anomalyLists.clear();
    // What is left of each rock, for the site score; one read with the list.
    let saved = {};
    if (scoreOf && usable.length > 0 && typeof miningState.readPersistedSystemEntities === "function") {
      try {
        saved = miningState.readPersistedSystemEntities(systemID) || {};
      } catch (_) {
        saved = {};
      }
    }
    const entry = { atMs: nowMs, sites: usable, saved };
    anomalyLists.set(systemID, entry);
    return entry;
  }

  // C31: what the belt ranking knows of a belt: what is left of each ore type,
  // never its rocks. Making one saves nothing (only a belt a miner goes to is
  // seeded). Shared by every corp; refreshed when the belt is listed or mined,
  // made again after EMPTY_BELT_MEMO_MS (renewed moon rocks).
  const summaries = new Map();

  function noteBelt(beltID, rows, nowMs) {
    const byType = new Map();
    for (const row of rows) {
      const typeID = toPositiveInt(row.yieldTypeID, 0);
      const quantity = toPositiveInt(row.remainingQuantity, 0);
      if (!typeID || !quantity) continue;
      const sum = byType.get(typeID);
      if (sum) sum.remainingQuantity += quantity;
      else byType.set(typeID, { yieldTypeID: typeID, yieldKind: "ore", unitVolume: Number(row.unitVolume) || 0, remainingQuantity: quantity });
    }
    summaries.delete(beltID);
    if (summaries.size >= MAX_BELT_SUMMARIES) summaries.delete(summaries.keys().next().value);
    summaries.set(beltID, { atMs: nowMs, rocks: [...byType.values()] });
  }

  // The saved ore rows of one belt that can be mined now.
  function readyRows(systemID, beltID, rows) {
    return rows.filter((row) => row && toPositiveInt(row.beltID, 0) === beltID &&
      String(row.yieldKind || "").trim().toLowerCase() === "ore" && isResourceAvailable(systemID, row));
  }

  // A plan summarises only a few belts: never-summarised ones first (in the
  // order given), then the oldest, so even one miner learns a wide radius.
  function learnBelts(candidates, nowMs) {
    if (typeof miningState.surveyBeltOre !== "function") return;
    const madeAt = (candidate) => summaries.get(candidate.beltID)?.atMs || 0;
    const due = candidates.filter((candidate) => {
      const cached = summaries.get(candidate.beltID);
      return !(cached && nowMs >= cached.atMs && nowMs - cached.atMs < EMPTY_BELT_MEMO_MS) && !sceneOccupied(candidate.systemID);
    }).sort((left, right) => madeAt(left) - madeAt(right));
    for (const { systemID, beltID } of due.slice(0, MAX_NEW_SUMMARIES)) {
      let rows = [];
      try {
        const survey = miningState.surveyBeltOre(systemID, beltID);
        if (survey && survey.success === true) rows = [...readyRows(systemID, beltID, survey.data.saved), ...survey.data.unsaved];
      } catch (error) {
        if (log) log.warn(`[PlayerCorpSim] belt ${beltID} of system ${systemID} not ranked: ${error.message}`);
      }
      noteBelt(beltID, rows, nowMs);
    }
  }

  // A listed site's rocks shaped like mineables, with what is left of each.
  function siteRocks(site, saved) {
    return (site.rocks || []).map((rock) => {
      const row = saved[rock.itemID];
      const current = row && (!row.siteInstanceID || Number(row.siteInstanceID) === Number(site.instanceID));
      return {
        yieldTypeID: toPositiveInt(rock.miningYieldTypeID ?? rock.yieldTypeID, 0),
        yieldKind: "ore",
        unitVolume: Number(rock.miningUnitVolume ?? rock.unitVolume) || 0,
        remainingQuantity: toPositiveInt(current ? row.remainingQuantity : rock.miningRemainingQuantity ?? rock.remainingQuantity, 0),
      };
    }).filter((rock) => rock.yieldTypeID && rock.remainingQuantity > 0);
  }

  // The worth per hold m3 of a site's rocks, best first up to one hold.
  function siteScore(rocks, capacityM3, valueOf) {
    let left = capacityM3;
    let total = 0;
    const priced = rocks.map((rock) => ({
      value: valueOf(rock.yieldTypeID),
      m3: rock.remainingQuantity * rock.unitVolume,
    })).sort((a, b) => b.value - a.value);
    for (const { value, m3 } of priced) {
      if (!(left > 0) || !(value > 0)) break;
      const take = Math.min(left, m3);
      total += take * value;
      left -= take;
    }
    return total / capacityM3;
  }

  function anomalyCandidates(homeSystemID, spread, range = jumpRange, allowSystem = null, nowMs = Date.now()) {
    const list = [];
    if (!oreAnomalies) return list;
    for (const { systemID, jumps } of systemsInRange(homeSystemID, range)) {
      if (allowSystem && !allowSystem(systemID)) continue;
      const { sites, saved } = usableAnomaliesOf(systemID, nowMs);
      const usable = (Array.isArray(sites) ? sites : [])
        .map((entry) => ({ siteID: toPositiveInt(entry && entry.siteID, 0), site: entry && entry.site }))
        .filter((entry) => entry.siteID > 0 && entry.site);
      if (usable.length === 0) continue;
      const offset = Math.abs(Math.trunc(spread)) % usable.length;
      for (const entry of [...usable.slice(offset), ...usable.slice(0, offset)]) {
        const siteName = siteLabelOf(entry.site);
        list.push({ systemID, beltID: entry.siteID, jumps, anomalySite: entry.site, saved, ...(siteName ? { siteName } : {}) });
      }
    }
    return list;
  }

  // The share of ore windows that may work an anomaly (0..100). 0 means belts
  // only, as the NPC setting means there: the fallback stays off too.
  function anomalyPercent() {
    if (!oreAnomalies) return 0;
    try {
      return Math.min(100, Math.max(0, Number(oreAnomalies.percent()) || 0));
    } catch (_error) {
      return 0;
    }
  }

  // True when this window works an ore anomaly first: one deterministic draw
  // a window against the anomaly share (the NPC ore-trip setting, so no second
  // switch). An op's own belt trip and a member already watched at its belt
  // keep their belt; the fallback below still offers an anomaly when that belt
  // has none (while the share is above 0).
  function anomalyFirstWindow(request, onGridMs) {
    if (!oreAnomalies || request.onSite === true || onGridMs > 0) return false;
    const percent = anomalyPercent();
    if (!(percent > 0)) return false;
    const nowMs = Number.isFinite(Number(request.nowMs)) ? Number(request.nowMs) : Date.now();
    const draw = windowUnit("corp-ore-anomaly-window", request.homeSystemID, request.spread || 0, request.windowMs, nowMs);
    return draw * 100 < percent;
  }

  function allowOf(request) {
    return typeof request.allowSystem === "function" ? request.allowSystem : null;
  }

  // request: { homeSystemID, shipTypeID, modules, charges, pilotSkills,
  // windowMs, spread, random, nowMs, jumpRange?, allowSystem?(systemID) ->
  // bool (systems it refuses are not mined) }. Plans one trip: a belt, or an
  // ore anomaly when this window's share lands there or no belt has ore, and
  // the allocations its cycles take from that site's roids. Pure: nothing is
  // depleted until commit (a chosen anomaly's rocks are seeded to the
  // persisted table first, as the NPC picker seeds the anomaly it picks).
  function plan(request = {}) {
    const shipTypeID = toPositiveInt(request.shipTypeID, 0);
    const pilotSkills = Array.isArray(request.pilotSkills) ? request.pilotSkills : [];
    const snapshots = offGrid.buildOffGridYieldSnapshots({
      shipTypeID,
      modules: request.modules || [],
      charges: request.charges || [],
      skillMap: skillMap(pilotSkills),
      resourceFamily: "ore",
    });
    if (snapshots.length === 0) return { success: false, errorMsg: "NO_MINING_FIT" };
    const capacityM3 = Math.max(0, Number(holdCapacityM3({ shipTypeID, modules: request.modules || [], pilotSkills })) || 0);
    if (!(capacityM3 > 0)) return { success: false, errorMsg: "NO_ORE_HOLD" };
    let looks = 0;
    // An anomaly attempt is a read of its own: it never eats the belts'
    // look budget, so a system full of empty anomalies cannot starve the
    // belts in the next system of a window.
    let siteLooks = 0;
    let occupied = 0;
    let skippedEmpty = 0;
    const memoNowMs = Number.isFinite(Number(request.nowMs)) ? Number(request.nowMs) : Date.now();
    const budget = { checks: 0 };
    // b33 mining in view: the time the member already mined on grid (its ore
    // is paid from the engine) comes off the window BEFORE the trip time, and
    // its predicted belt may be in an occupied system (the member is there).
    const onGridMs = Math.max(0, Math.trunc(Number(request.onGridMs) || 0));
    const windowMs = Math.max(0, Number(request.windowMs) - onGridMs);
    const watchedBeltID = onGridMs > 0 ? toPositiveInt(request.preferBeltID, 0) : 0;
    // Item 87 fixC2 (RV-87 59; design 8a): a wing's riding member works the
    // LEAD's site. The caller passes that site explicitly; it is planned exactly
    // as any belt trip (the member's own hull, modules, skills and roll) but
    // never falls back to another belt - the member flew to THIS one. Null when
    // the site cannot be worked (occupied scene, empty rocks, no time left).
    const forceSystemID = toPositiveInt(request.forceSystemID, 0);
    const forceBeltID = toPositiveInt(request.forceBeltID, 0);
    const forceJumps = Math.max(0, Math.trunc(Number(request.forceJumps) || 0));
    // An op passes its own range (0: the staging system only), its staging
    // belt, and onSite: the miners are already there, so no trip time.
    const range = Number.isFinite(Number(request.jumpRange)) ? Math.max(0, Math.trunc(Number(request.jumpRange))) : jumpRange;
    const random = typeof request.random === "function" ? request.random : Math.random;

    // MINING-REACH r2: a rock no hull in the crew can mine (a Mercoxit rock and no deep-core
    // module, a grade the crystals cannot load) is not a reason to plan the site. The plan passes
    // the site and finds another ore or another site; nothing compatible -> NO_ORE_IN_RANGE.
    const crewMines = new Map();
    function mineableByCrew(mineables) {
      if (typeof offGrid.compatible !== "function") return mineables;
      return mineables.filter((rock) => {
        let can = crewMines.get(rock.yieldTypeID);
        if (can === undefined) crewMines.set(rock.yieldTypeID, can = snapshots.some(snapshot => offGrid.compatible(snapshot, rock)));
        return can;
      });
    }

    const values = new Map();
    function valueOf(typeID) {
      let value = values.get(typeID);
      if (value === undefined) values.set(typeID, value = scoreOf ? Math.max(0, Number(scoreOf(typeID, request)) || 0) : 0);
      return value;
    }

    // ISK per m3 of the plain ore, best first up to one hold, at the site this
    // miner would work otherwise: this window's anomaly, else its usual belt
    // (from the summary, which saves nothing). 0: no plain ore to give up.
    let plainWorth = null;
    function plainOreWorth() {
      if (plainWorth !== null) return plainWorth;
      const plain = (rocks) => mineableByCrew(rocks).filter((rock) => !(valueOf(rock.yieldTypeID) > 0));
      let rocks = [];
      for (const site of anomalyFirstWindow(request, onGridMs)
        ? anomalyCandidates(request.homeSystemID, request.spread || 0, range, allowOf(request), memoNowMs) : []) {
        if (!sceneOccupied(site.systemID)) rocks = plain(siteRocks(site.anomalySite, site.saved));
        if (rocks.length) break;
      }
      let surveys = 0;
      for (const belt of rocks.length ? [] : legalBelts()) {
        if (!summaries.has(belt.beltID) && surveys++ < MAX_BELT_LOOKS) learnBelts([belt], memoNowMs);
        rocks = plain(summaries.get(belt.beltID)?.rocks || []);
        if (rocks.length) break;
      }
      const m3 = rocks.reduce((sum, rock) => sum + rock.remainingQuantity * rock.unitVolume, 0);
      return (plainWorth = m3 > 0 ? siteScore(rocks, Math.min(capacityM3, m3), (typeID) => Number(oreValue(typeID)) || 0) : 0);
    }

    // The score of an ore at a site of this system: low-sec and null-sec take
    // rare ore first whatever it is worth.
    function valueAt(systemID) {
      if (!isHighSec(systemID)) return valueOf;
      return (typeID) => {
        const value = valueOf(typeID);
        return value > 0 && value >= plainOreWorth() ? value : 0;
      };
    }

    // Rare rocks first, whatever their price against plain ore (high-sec:
    // valueAt); rocks of one ore start at a member's own, so a corp does not
    // pile on one rock. A site without rare ore keeps its order.
    function rareFirst(rocks, systemID) {
      const value = valueAt(systemID);
      if (!rocks.some((rock) => value(rock.yieldTypeID) > 0)) return rocks;
      const sorted = [...rocks].sort((left, right) => value(right.yieldTypeID) - value(left.yieldTypeID));
      const spread = Math.abs(Math.trunc(request.spread || 0));
      const out = [];
      for (let from = 0, to = 0; from < sorted.length; from = to) {
        while (to < sorted.length && sorted[to].yieldTypeID === sorted[from].yieldTypeID) to += 1;
        const run = sorted.slice(from, to);
        out.push(...run.slice(spread % run.length), ...run.slice(0, spread % run.length));
      }
      return out;
    }

    // The trip's yield from the listed mineables, as the plan's data.
    function trip(candidate, mineables, minedMs) {
      const run = offGrid.runOffGridMiningCycles({
        snapshots,
        // An op's miners are planned before any of them commits: one shared
        // rare rock first would leave all but one with nothing.
        mineables: request.onSite === true ? mineables : rareFirst(mineables, candidate.systemID),
        capacityM3,
        holdVolumeM3: 0,
        elapsedMs: minedMs,
        maxCycles: MAX_CYCLES_PER_WINDOW,
        efficiency,
        random,
        randomInt: () => Math.floor(random() * 101),
      });
      const allocations = (run.allocations || [])
        .filter((entry) => toPositiveInt(entry.requestedQuantity, 0) > 0)
        .map((entry) => ({
          entityID: toPositiveInt(entry.entityID, 0),
          requestedQuantity: toPositiveInt(entry.requestedQuantity, 0),
          transferredQuantity: Math.max(0, Math.trunc(Number(entry.transferredQuantity) || 0)),
          yieldTypeID: toPositiveInt(entry.yieldTypeID, 0),
          unitVolume: Number(entry.unitVolume) || 0,
        }));
      return {
        success: true,
        data: {
          systemID: candidate.systemID,
          beltID: candidate.beltID,
          jumps: candidate.jumps,
          minedMs,
          capacityM3,
          cyclesRun: run.cyclesRun || 0,
          stopReason: run.stopReason || null,
          allocations,
          beltLooks: looks + siteLooks,
          ...(candidate.anomalySite ? { siteID: candidate.beltID, anomalySite: true } : {}),
          siteKind: candidate.anomalySite ? "anomaly" : "belt",
          ...(candidate.siteName ? { siteName: candidate.siteName } : {}),
        },
      };
    }

    // Item 87 fixC2: the wing's shared site, planned as this member's own trip
    // (own snapshots/cycles/roll). A site somebody is in cannot be mined off
    // grid, so it is refused like any other occupied belt; the caller keeps the
    // member's own plan then.
    function planForced() {
      if (sceneOccupied(forceSystemID)) return null;
      const listed = orderMineables(offGrid.listOffGridMineables({
        systemID: forceSystemID,
        beltID: forceBeltID,
        resourceFamily: "ore",
        nowMs: request.nowMs,
      }));
      const mineables = mineableByCrew(listed);
      if (mineables.length === 0) return null;
      const minedMs = request.onSite === true
        ? Math.max(0, windowMs)
        : Math.max(0, windowMs - TRIP_BASE_MS - forceJumps * 2 * TRIP_PER_JUMP_MS);
      if (minedMs <= 0) return null;
      return trip({ systemID: forceSystemID, beltID: forceBeltID, jumps: forceJumps }, mineables, minedMs);
    }

    const tripMsOf = (jumps) => Math.max(0, windowMs - TRIP_BASE_MS - jumps * 2 * TRIP_PER_JUMP_MS);
    // A site's score, less the share of the window its travel takes.
    const worth = (rocks, minedMs, systemID) => (scoreOf && windowMs > 0
      ? siteScore(rocks, capacityM3, valueAt(systemID)) * (minedMs / windowMs)
      : 0);

    let beltList = null;
    function legalBelts() {
      beltList = beltList || candidateBelts(request.homeSystemID, request.spread || 0, range, request.preferBeltID, allowOf(request));
      return beltList;
    }

    // C31: a site is ranked only if the miner has there at least half the mining
    // time of the nearest legal belt. A jump out and back takes 2 per-jump times,
    // so the extra jumps may cost at most half the nearest belt's mining time.
    function reachJumps() {
      const list = legalBelts();
      const nearest = list.length > 0 ? list.reduce((least, entry) => Math.min(least, entry.jumps), range) : 0;
      return Math.min(range, nearest + Math.floor(tripMsOf(nearest) / (4 * TRIP_PER_JUMP_MS)));
    }

    // Anomalies and belts, most valuable first; beyond reachJumps a site scores
    // 0. The sort is stable, so equal scores (all ordinary ore) stay nearest
    // first, by system ID, then spread. An anomaly with no rock this crew can
    // mine is not ranked at all.
    const anomaliesTo = new Map();
    function rankedAnomalies(limit = range) {
      let list = anomaliesTo.get(limit);
      if (list) return list;
      const reach = scoreOf ? reachJumps() : 0;
      list = anomalyCandidates(request.homeSystemID, request.spread || 0, limit, allowOf(request), memoNowMs)
        .flatMap((candidate) => {
          if (!scoreOf) return [{ ...candidate, score: 0 }];
          const rocks = mineableByCrew(siteRocks(candidate.anomalySite, candidate.saved));
          if (rocks.length === 0) return [];
          return [{ ...candidate, score: candidate.jumps <= reach ? worth(rocks, tripMsOf(candidate.jumps), candidate.systemID) : 0 }];
        })
        .sort((left, right) => right.score - left.score);
      anomaliesTo.set(limit, list);
      return list;
    }

    // An op's belt and a watched member keep their order.
    let rankedBeltList = null;
    function rankedBelts() {
      if (rankedBeltList) return rankedBeltList;
      if (!scoreOf || request.onSite === true || onGridMs > 0 || forceSystemID) return (rankedBeltList = legalBelts());
      const reach = reachJumps();
      learnBelts(legalBelts().filter((candidate) => candidate.jumps <= reach), memoNowMs);
      const rare = [];
      const rest = [];
      for (const candidate of legalBelts()) {
        let score = 0;
        const known = candidate.jumps <= reach && !sceneOccupied(candidate.systemID) && summaries.get(candidate.beltID);
        if (known) score = worth(mineableByCrew(known.rocks), tripMsOf(candidate.jumps), candidate.systemID);
        if (score > 0) rare.push({ ...candidate, score });
        else rest.push(candidate);
      }
      rankedBeltList = [...rare.sort((left, right) => right.score - left.score), ...rest];
      return rankedBeltList;
    }

    // One ore-anomaly trip this window, or null when no site is usable (the
    // window then works belts, or reports the belt failure as before). An op
    // chunk stays at the op's belt (onSite), as its crew is there on grid.
    // floor: only a site worth more than this (a belt's score) is taken.
    function planAnomalies(floor = -1, rejected = [], sites = null) {
      if (request.onSite === true || !(anomalyPercent() > 0)) return null;
      let tried = 0;
      for (const candidate of sites || rankedAnomalies()) {
        if (tried >= MAX_BELT_LOOKS || candidate.score <= floor) break;
        if (sceneOccupied(candidate.systemID)) {
          occupied += 1;
          rejected.push({ candidate, reason: "occupied" });
          continue;
        }
        tried += 1;
        siteLooks += 1;
        // The site's rocks must be in the persisted table before they can be
        // listed; seed() is the NPC picker's own step for a chosen anomaly.
        if (oreAnomalies.seed(candidate.systemID, candidate.anomalySite) === false) continue;
        const mineables = mineableByCrew(orderMineables(offGrid.listOffGridMineables({
          systemID: candidate.systemID,
          beltID: candidate.beltID,
          resourceFamily: "ore",
          nowMs: request.nowMs,
        })));
        const minedMs = tripMsOf(candidate.jumps);
        // The list can be a minute old: the rocks just read must still beat the floor.
        if (mineables.length === 0 || (floor >= 0 && worth(mineables, minedMs, candidate.systemID) <= floor)) {
          rejected.push({ candidate, reason: "no crew ore" });
          continue;
        }
        if (minedMs <= 0) continue;
        return trip(candidate, mineables, minedMs);
      }
      return null;
    }

    // C31: rare ore beats the draw. An anomaly worth more than the belt a member
    // would work is taken whatever the window's share says; a belt worth more
    // than every free anomaly likewise. null: nothing rare, plan as before.
    // Share 0 means no anomalies. A watched member and an op's on-site trip keep
    // their place.
    function planByValue() {
      if (!scoreOf || onGridMs > 0 || request.onSite === true) return null;
      const anomalies = anomalyPercent() > 0 ? rankedAnomalies(reachJumps()) : [];
      const top = anomalies[0];
      const rareBelt = rankedBelts()[0];
      if (!(top && top.score > 0) && !(rareBelt && rareBelt.score > 0)) return null;
      const belt = findBelt();
      const beltWorth = belt.candidate && belt.candidate.jumps <= reachJumps() ? worth(belt.mineables, belt.minedMs, belt.candidate.systemID) : 0;
      const rejected = [];
      const anomaly = planAnomalies(beltWorth, rejected, anomalies);
      if (anomaly) {
        const taken = anomalies.find((entry) => entry.beltID === anomaly.data.beltID);
        notePick("taken", taken, rejected, beltWorth);
        return anomaly;
      }
      if (top && top.score > 0) notePick("not taken", top, rejected, beltWorth);
      const free = anomalies.find((entry) => !sceneOccupied(entry.systemID));
      return beltWorth > (free ? free.score : 0) ? planBelts() : null;
    }

    // One INFO line per new pick of a corp's hull, not one a window.
    function notePick(verdict, candidate, rejected, beltWorth) {
      if (!log || typeof log.info !== "function") return;
      const other = rejected[0];
      const key = [request.corporationID, request.shipTypeID, verdict, candidate.beltID, other && other.candidate.beltID, other && other.reason].join(":");
      if (loggedPicks.has(key)) return;
      if (loggedPicks.size >= 1024) loggedPicks.clear();
      loggedPicks.add(key);
      const allow = allowOf(request);
      const closed = allow ? systemsInRange(request.homeSystemID, range).filter((entry) => !allow(entry.systemID)).length : 0;
      const at = (entry) => `system ${entry.systemID} site ${entry.siteName || entry.beltID} (${entry.beltID}) jumps ${entry.jumps} score ${Math.round(entry.score)}`;
      log.info(`[PlayerCorpSim] rare ore ${verdict}: corp ${toPositiveInt(request.corporationID, 0)} hull ${toPositiveInt(request.shipTypeID, 0)}, ` +
        `${at(candidate)}; belt score ${Math.round(beltWorth)}; rejected ${other ? `${at(other.candidate)}: ${other.reason}` : "none"}; ` +
        `${closed} system(s) in radius ${range} closed by floor or danger`);
    }

    // Playtest-2 item 8: an op sent to an ore anomaly mines that site on site, as it would a belt.
    // Null when the preferred site is not a usable anomaly of the op's system (a belt, or a site
    // that is gone or mined out), so the belt plan decides as before.
    let siteBusy = false;
    function planOnSiteAnomaly() {
      const wanted = toPositiveInt(request.preferBeltID, 0);
      if (request.onSite !== true || !wanted || !oreAnomalies) return null;
      const candidate = anomalyCandidates(request.homeSystemID, 0, 0, null, memoNowMs)
        .find((entry) => entry.beltID === wanted);
      if (!candidate) return null;
      // An intact anomaly in a loaded scene is busy (live players there), not gone: dev's BELTS_OCCUPIED, 0 ore.
      if (sceneOccupied(candidate.systemID) && !watchedBeltID) { siteBusy = true; return null; }
      if (oreAnomalies.seed(candidate.systemID, candidate.anomalySite) === false) return null;
      const mineables = mineableByCrew(orderMineables(offGrid.listOffGridMineables({
        systemID: candidate.systemID,
        beltID: candidate.beltID,
        resourceFamily: "ore",
        nowMs: request.nowMs,
      })));
      if (mineables.length === 0) return null;
      return trip(candidate, mineables, Math.max(0, windowMs || 0));
    }

    // Item 18 C: an op ordered to a site that is not a belt of its system (an ore anomaly) mines THAT
    // site or nothing. A gone, mined-out or busy anomaly never turns into another belt's ore.
    function siteGoneForOnSiteOrder() {
      const wanted = toPositiveInt(request.preferBeltID, 0);
      if (request.onSite !== true || !wanted || !oreAnomalies) return false;
      return !beltIDsOf(request.homeSystemID).includes(wanted);
    }

    // The first belt with work for this crew ({ candidate, mineables, minedMs }),
    // or the plan's answer without one ({ result }). Read once a plan.
    let foundBelt = null;
    function findBelt() {
      foundBelt = foundBelt || searchBelts();
      return foundBelt;
    }

    function planBelts() {
      const found = findBelt();
      return found.candidate ? trip(found.candidate, found.mineables, found.minedMs) : found.result;
    }

    function searchBelts(list = rankedBelts()) {
      let tries = 0;
      for (const candidate of list) {
        if (tries >= MAX_BELT_LOOKS) break;
        const watched = watchedBeltID && candidate.beltID === watchedBeltID;
        if (sceneOccupied(candidate.systemID) && !watched) {
          occupied += 1;
          continue;
        }
        // Mined on grid for the whole window: nothing left for the virtual commit.
        if (watched && windowMs <= 0) {
          return { result: {
            success: true,
            data: { systemID: candidate.systemID, beltID: candidate.beltID, jumps: candidate.jumps, minedMs: 0, capacityM3, cyclesRun: 0, stopReason: "ON_GRID", allocations: [], beltLooks: looks, onGridMs,
              siteKind: "belt", ...(candidate.siteName ? { siteName: candidate.siteName } : {}) },
          } };
        }
        // A belt known to be mined out is not a look. The watched belt is always
        // looked at: the member was seen mining there.
        if (!watched && knownMinedOut(candidate.systemID, candidate.beltID, memoNowMs, budget)) {
          skippedEmpty += 1;
          continue;
        }
        looks += 1;
        tries += 1;
        const listed = orderMineables(offGrid.listOffGridMineables({
          systemID: candidate.systemID,
          beltID: candidate.beltID,
          resourceFamily: "ore",
          nowMs: request.nowMs,
        }));
        if (scoreOf) noteBelt(candidate.beltID, listed, memoNowMs);
        const mineables = mineableByCrew(listed);
        if (mineables.length === 0) {
          // A raw listing with nothing in it is a mined-out belt, mined out after its system
          // was learned: remember it so the next window skips it instead of spending a look.
          // A listing the crew filter emptied is different: a refit or a deep-core module
          // makes it mineable again, so it is never memoised as empty.
          if (listed.length === 0) noteEmptyListing(candidate.systemID, candidate.beltID, memoNowMs, budget);
          continue;
        }
        const minedMs = request.onSite === true
          ? Math.max(0, windowMs || 0)
          : Math.max(0, windowMs - TRIP_BASE_MS - candidate.jumps * 2 * TRIP_PER_JUMP_MS);
        if (minedMs <= 0) return { result: { success: false, errorMsg: "NO_TIME_TO_MINE" } };
        // The ranking can be old: no rare ore in the rocks just read, so the usual home choice.
        if (candidate.score > 0 && worth(mineables, minedMs, candidate.systemID) <= 0) return searchBelts(legalBelts());
        return { candidate, mineables, minedMs };
      }
      // The ranked looks can all go to belts emptied since: then the usual order, once.
      if (list !== legalBelts()) return searchBelts(legalBelts());
      return { result: { success: false, errorMsg: occupied > 0 && looks === 0 && skippedEmpty === 0 ? "BELTS_OCCUPIED" : "NO_ORE_IN_RANGE", data: { beltLooks: looks + siteLooks } } };
    }

    // A wing's shared site is not a choice: work exactly it, or report none.
    if (forceSystemID && forceBeltID) {
      return planForced() || { success: false, errorMsg: "NO_ORE_IN_RANGE", data: { beltLooks: 0 } };
    }

    const onSiteAnomaly = planOnSiteAnomaly();
    if (onSiteAnomaly) return onSiteAnomaly;
    if (siteGoneForOnSiteOrder()) {
      if (siteBusy) return { success: false, errorMsg: "BELTS_OCCUPIED", data: { beltLooks: 0, siteID: toPositiveInt(request.preferBeltID, 0) } };
      return { success: false, errorMsg: "SITE_GONE", data: { beltLooks: 0, siteID: toPositiveInt(request.preferBeltID, 0), systemID: toPositiveInt(request.homeSystemID, 0) } };
    }
    const byValue = planByValue();
    if (byValue) return byValue;
    const anomalyFirst = anomalyFirstWindow(request, onGridMs);
    if (anomalyFirst) {
      const anomaly = planAnomalies();
      if (anomaly) return anomaly;
    }
    const belts = planBelts();
    if (belts.success || anomalyFirst) return belts;
    return planAnomalies() || belts;
  }

  // Depletes the planned allocations from the persisted roids in one
  // transaction keyed by the window, and returns the ore that reached the
  // hold. Resolves { success, data: { ore: [{ typeID, quantity }] } }, or
  // { success: false, retry: true } when the mining table is busy.
  function commit(pending = {}, nowMs = Date.now()) {
    const allocations = Array.isArray(pending.allocations) ? pending.allocations : [];
    if (allocations.length === 0) return { success: true, data: { ore: [] } };
    let result;
    try {
      result = miningState.applyPersistedMiningBatch({
        transactionID: String(pending.key),
        eventID: `player-corp-member:${toPositiveInt(pending.characterID, 0)}`,
        systemID: toPositiveInt(pending.systemID, 0),
        beltID: toPositiveInt(pending.beltID, 0),
        allocations: allocations.map((entry) => ({ entityID: entry.entityID, requestedQuantity: entry.requestedQuantity })),
      }, {
        nowMs,
        isSystemSceneLoaded: (systemID) => sceneOccupied(systemID),
      });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] mining commit ${pending.key} threw: ${error.message}`);
      return { success: false, retry: true, errorMsg: "MINING_COMMIT_FAILED" };
    }
    if (!result || result.success !== true) {
      const errorMsg = result && result.errorMsg || "MINING_COMMIT_FAILED";
      if (RETRYABLE_COMMIT_ERRORS.has(errorMsg)) return { success: false, retry: true, errorMsg };
      // Somebody warped in, or the roids went: this trip found nothing.
      return { success: true, data: { ore: [], refused: errorMsg } };
    }
    const minedBelt = toPositiveInt(pending.beltID, 0);
    if (summaries.has(minedBelt)) {
      try {
        const rows = Object.values(miningState.readPersistedSystemEntities(pending.systemID) || {});
        noteBelt(minedBelt, readyRows(pending.systemID, minedBelt, rows), nowMs);
      } catch (_) {
        summaries.delete(minedBelt);
      }
    }
    // An empty scene in that system keeps its own copy of the roids.
    const scene = getScene(pending.systemID);
    if (scene && typeof miningState.syncPersistedMiningBatchToScene === "function") {
      try {
        miningState.syncPersistedMiningBatchToScene(scene, result.data, { broadcast: false, nowMs });
      } catch (error) {
        if (log) log.warn(`[PlayerCorpSim] scene sync after ${pending.key} failed: ${error.message}`);
      }
    }
    // The transaction may accept less than was asked; the hold gets the same
    // share of what the cycles transferred.
    const accepted = new Map((result.data && result.data.results || [])
      .map((row) => [toPositiveInt(row && row.entityID, 0), Math.max(0, Math.trunc(Number(row && row.acceptedQuantity) || 0))]));
    const byType = new Map();
    for (const entry of allocations) {
      const got = accepted.get(entry.entityID) || 0;
      const share = entry.requestedQuantity > 0 ? Math.min(1, got / entry.requestedQuantity) : 0;
      const quantity = Math.floor(entry.transferredQuantity * share);
      if (quantity > 0) byType.set(entry.yieldTypeID, (byType.get(entry.yieldTypeID) || 0) + quantity);
    }
    return {
      success: true,
      data: {
        ore: [...byType].map(([typeID, quantity]) => ({ typeID, quantity })).sort((left, right) => left.typeID - right.typeID),
      },
    };
  }

  // Step 10: the distinct ore types on a system's belts (what scouting records
  // and ore-need placement scores). Reads the same mineables the trips use.
  function oreTypesIn(systemID, nowMs) {
    const found = new Set();
    const systemBelts = belts(toPositiveInt(systemID, 0)) || [];
    // The system's belts are seeded in one baseline pass (one asteroid build
    // and one read of the system's rows) instead of one pass per belt; the
    // listing below then finds every belt seeded.
    seedBelts(systemID, systemBelts, nowMs);
    for (const belt of systemBelts) {
      const beltID = toPositiveInt(belt && (belt.itemID ?? belt.beltID), 0);
      if (!beltID) continue;
      for (const mineable of offGrid.listOffGridMineables({ systemID, beltID, resourceFamily: "ore", nowMs }) || []) {
        found.add(toPositiveInt(mineable && mineable.yieldTypeID, 0));
      }
    }
    found.delete(0);
    return [...found].sort((left, right) => left - right);
  }

  // Seeds the baselines of the given belts in one call. Never throws; a
  // failure leaves the per-belt seeding of the listing to try.
  function seedBelts(systemID, systemBelts, nowMs) {
    if (!miningState || typeof miningState.ensurePersistedAsteroidBaselines !== "function") return;
    const beltIDs = systemBelts.map((belt) => toPositiveInt(belt && (belt.itemID ?? belt.beltID), 0)).filter(Boolean);
    if (beltIDs.length < 2) return;
    try {
      miningState.ensurePersistedAsteroidBaselines(toPositiveInt(systemID, 0), { beltIDs, nowMs });
    } catch (_) {
      // The listing seeds belt by belt.
    }
  }

  return Object.freeze({ candidateBelts, commit, oreTypesIn, plan, systemsInRange });
}

module.exports = {
  DEFAULT_JUMP_RANGE,
  EMPTY_BELT_MEMO_MS,
  MAX_BELT_CHECKS_PER_WINDOW,
  MAX_BELT_LOOKS,
  TRIP_BASE_MS,
  TRIP_PER_JUMP_MS,
  createIdleMining,
  rareOreScore,
};
