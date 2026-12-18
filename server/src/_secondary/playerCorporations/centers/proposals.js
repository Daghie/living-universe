"use strict";

// Operation centers (step 10): proposals. Once per planner refresh per corp the
// engine looks for needs and opportunities and keeps at most one proposal per
// kind, shown in plans.centers.proposals (the Proposals section of the Centers
// page and the count on its menu entry). A proposal is never a blocker, a mail,
// a Needs you item or a notice: it only sits in that list.
//
// Kinds, in list order:
//   safe-base  pilots wait for a base that survives (an office there, or a role on one)
//   ore        the plans lack minerals no mining base's area holds ore for
//   deeper     3+ pilots of a class work 0.3 or more above their floor
//   haulers    the Hauler bottleneck of step 8b
//
// The four limits:
//   - one open proposal per kind; a different, better candidate replaces it
//     only after it has been the best for PROPOSAL_HOLD_MS itself;
//   - a kind's reason must hold PROPOSAL_HOLD_MS (continuously: a refresh
//     without it resets the clock) before its first proposal shows;
//   - when a reason is gone its proposal is dropped at once;
//   - a dismissed key (kind:station:reason code) is never proposed again.
// State per corp at /proposals/<corpID> =
//   { open: { [kind]: { key, id, sinceMs, title, reason, stationID } },
//     pending: { [kind]: { key, firstSeenMs } }, reasonSince: { [kind]: ms },
//     dismissed: { [key]: atMs } }.

const crypto = require("node:crypto");
const { shownSecurity } = require("./operationCenters");
const { ratBand } = require("./scouting");

const PROPOSAL_HOLD_MS = 2 * 3600 * 1000;
const KINDS = Object.freeze(["safe-base", "ore", "deeper", "haulers"]);
const MAX_DISMISSED = 200;
const SAFE_BASE_JUMPS = 10;
const DEEPER_JUMPS = 5;
const DEEPER_MARGIN_TENTHS = 3;
const DEEPER_MIN_PILOTS = 3;
const SCOUT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

const toId = (value) => Math.trunc(Number(value)) || 0;
const tenthsOf = (security) => {
  const shown = shownSecurity(security);
  return Number.isNaN(shown) ? null : Math.round(shown * 10);
};
const showTenths = (value) => (value / 10).toFixed(1);
const hullWords = (hullClass) => String(hullClass || "").replace(/_/g, " ");

function idOf(key) {
  return crypto.createHash("sha1").update(String(key)).digest("hex").slice(0, 12);
}

function ago(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function emptyState() {
  return { open: {}, pending: {}, reasonSince: {}, dismissed: {} };
}

// deps: { centers (operationCenters), placements (basePlacement: pilotsOf,
// miningOreScore), scouting, systemsWithin, securityOf, jumps, stationsInSystem,
// systemNameOf, oreScore(typeID, short), typeName, repo?, table?, now?, log? }
function createProposals(deps = {}) {
  const { centers, placements, scouting } = deps;
  if (!centers || typeof centers.of !== "function") throw new TypeError("createProposals requires centers");
  for (const name of ["systemsWithin", "securityOf"]) {
    if (typeof deps[name] !== "function") throw new TypeError(`createProposals requires ${name}`);
  }
  const { systemsWithin, securityOf } = deps;
  const jumps = typeof deps.jumps === "function" ? deps.jumps : () => NaN;
  const stationsInSystem = typeof deps.stationsInSystem === "function" ? deps.stationsInSystem : () => [];
  const systemNameOf = typeof deps.systemNameOf === "function" ? deps.systemNameOf : (id) => String(id);
  const oreScore = typeof deps.oreScore === "function" ? deps.oreScore : null;
  // A type with no known name still reads as "type <id>", never "null".
  const typeName = (typeID) => (typeof deps.typeName === "function" && deps.typeName(typeID)) || `type ${typeID}`;
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();
  // States read while the row was unreadable: never written back, so a read
  // error cannot wipe the saved dismissals.
  const unreadable = new WeakSet();

  function load(corpID) {
    if (cache.has(corpID)) return cache.get(corpID);
    let value = emptyState();
    if (repo) {
      try {
        const result = repo.read(table, `/proposals/${corpID}`);
        if (result && result.success && result.data && typeof result.data === "object") {
          const data = result.data;
          value = {
            open: data.open && typeof data.open === "object" ? data.open : {},
            pending: data.pending && typeof data.pending === "object" ? data.pending : {},
            reasonSince: data.reasonSince && typeof data.reasonSince === "object" ? data.reasonSince : {},
            dismissed: data.dismissed && typeof data.dismissed === "object" ? data.dismissed : {},
          };
        }
      } catch (error) {
        if (log) log.warn(`[proposals] state unreadable corp=${corpID}: ${error.message}`);
        unreadable.add(value);
        return value;
      }
    }
    cache.set(corpID, value);
    return value;
  }

  function save(corpID, state) {
    if (unreadable.has(state)) return;
    cache.set(corpID, state);
    if (!repo) return;
    try {
      repo.write(table, `/proposals/${corpID}`, state);
    } catch (error) {
      if (log) log.warn(`[proposals] state not saved corp=${corpID}: ${error.message}`);
    }
  }

  const distance = (from, to) => {
    let value = NaN;
    try {
      value = Number(jumps(from, to));
    } catch (_) {
      value = NaN;
    }
    return Number.isFinite(value) ? value : Infinity;
  };
  const secOf = (systemID) => {
    try {
      return tenthsOf(securityOf(systemID));
    } catch (_) {
      return null;
    }
  };
  const within = (systemID, radius) => {
    let list = [];
    try {
      list = systemsWithin(systemID, radius) || [];
    } catch (_) {
      list = [];
    }
    return list.map((entry) => (typeof entry === "object" && entry
      ? { systemID: toId(entry.systemID), jumps: Number.isFinite(Number(entry.jumps)) ? Number(entry.jumps) : null }
      : { systemID: toId(entry), jumps: null })).filter((entry) => entry.systemID);
  };
  // The first NPC station of a system: { stationID, stationName } or null.
  function stationOf(systemID) {
    let list = [];
    try {
      list = (stationsInSystem(systemID) || []).filter((station) => toId(station && station.stationID));
    } catch (_) {
      list = [];
    }
    if (!list.length) return null;
    list.sort((a, b) => toId(a.stationID) - toId(b.stationID));
    return { stationID: toId(list[0].stationID), stationName: String(list[0].stationName || `station ${toId(list[0].stationID)}`) };
  }

  // Scout facts for a system, or "" when nobody scouted it.
  function scoutFacts(scouted, systemID) {
    const entry = scouted[systemID];
    if (!entry) return "";
    const sites = ["data", "relic", "combat", "gas"].filter((kind) => entry.sites[kind] > 0)
      .map((kind) => `${entry.sites[kind]} ${kind}`);
    const parts = [];
    if (sites.length) parts.push(`${sites.join(", ")} sites`);
    if (entry.ore.length) parts.push(`ore ${entry.ore.map((typeID) => typeName(typeID)).join(", ")}`);
    return ` Scouted ${ago(now() - entry.atMs)}${parts.length ? `: ${parts.join("; ")}` : ""}.`;
  }

  // ---- the kinds: each answers { need, candidates } (best first), or null
  // when it cannot tell now (its state is then left as it is) ----

  function evaluateKinds(corpID, input, scouted) {
    const view = centers.of(corpID);
    const hqCenter = view.centers.find((center) => center.isHQ) || null;
    const hqSystem = hqCenter ? toId(hqCenter.solarSystemID) : 0;
    const hqName = hqCenter ? (hqCenter.systemName || systemNameOf(hqSystem)) : "the HQ";
    // Offices (every active office, centers or not): { stationID, systemID, name, usable center }.
    const offices = (centers.options(corpID) || []).map((option) => {
      const place = centers.placeOf(option.stationID);
      return {
        stationID: toId(option.stationID),
        systemID: toId(place.solarSystemID),
        name: place.stationName,
        center: view.centers.find((center) => toId(center.stationID) === toId(option.stationID)) || null,
      };
    });
    const hasRole = (office, role) => Boolean(office.center && !office.center.lost && !office.center.decommissioned
      && office.center.roles.includes(role));
    const officeSystems = new Set(offices.map((office) => office.systemID));
    const pilots = placements && typeof placements.pilotsOf === "function" ? placements.pilotsOf(corpID) : [];
    const out = {};

    // A candidate at a system: the role on an existing office there, else a new office.
    function candidateAt({ systemID, role, newTitle, key, reason, kind }) {
      const office = offices.find((entry) => entry.systemID === systemID && !hasRole(entry, role));
      if (office) {
        const word = role === "mining" ? "a mining base" : "combat staging";
        return { kind, key: key(office.stationID), title: `Make ${office.name} ${word}`, reason, stationID: office.stationID, systemID };
      }
      if (officeSystems.has(systemID)) return null;
      const station = stationOf(systemID);
      return station ? { kind, key: key(station.stationID), title: newTitle(station.stationName), reason, stationID: station.stationID, systemID } : null;
    }

    // 1. safe-base: pilots wait for a base.
    {
      const groups = new Map();
      for (const pilot of pilots) {
        if (!pilot.waiting || pilot.coverLost) continue;
        const key = `${pilot.careerRole}:${pilot.hullClass}`;
        const group = groups.get(key) || { ...pilot, count: 0 };
        group.count += 1;
        groups.set(key, group);
      }
      const list = [...groups.values()];
      if (!list.length) {
        out["safe-base"] = { need: false, candidates: [] };
      } else {
        // The strictest floor first (a base it survives serves the looser
        // groups too); the next group only when it has no candidate.
        const order = [...list].sort((a, b) => b.floor - a.floor || b.count - a.count);
        const candidates = [];
        const ring = [{ systemID: hqSystem, jumps: 0 }, ...within(hqSystem, SAFE_BASE_JUMPS)]
          .map((entry) => ({ ...entry, jumps: entry.jumps === null ? distance(hqSystem, entry.systemID) : entry.jumps }))
          .filter((entry) => entry.jumps <= SAFE_BASE_JUMPS)
          .sort((a, b) => a.jumps - b.jumps || a.systemID - b.systemID);
        for (const group of order) {
          const floor = Math.round(group.floor * 10);
          const role = group.careerRole === "miner" ? "mining" : "combat";
          for (const entry of ring) {
            const sec = secOf(entry.systemID);
            if (sec === null || sec < floor) continue;
            const name = systemNameOf(entry.systemID);
            const reason = `${group.count} ${hullWords(group.hullClass)} pilots have no safe base. ${name} (${showTenths(sec)}) is ${entry.jumps} jump${entry.jumps === 1 ? "" : "s"} from ${hqName}.${scoutFacts(scouted, entry.systemID)}`;
            const found = candidateAt({
              systemID: entry.systemID,
              role,
              newTitle: (station) => `Open an office at ${station}`,
              key: (stationID) => `safe-base:${stationID}:${group.hullClass}`,
              reason,
              kind: "safe-base",
            });
            if (found) candidates.push(found);
          }
          if (candidates.length) break;
        }
        out["safe-base"] = { need: true, candidates };
      }
    }

    // 2. ore: minerals the plans lack that no mining base's area holds ore for.
    if (input.minerals === null || input.minerals === undefined || !oreScore || !placements || typeof placements.miningOreScore !== "function") {
      out.ore = null;
    } else {
      const short = {};
      for (const row of input.minerals) if (row && Number(row.short) > 0) short[toId(row.typeID)] = Number(row.short);
      const miners = pilots.filter((pilot) => pilot.careerRole === "miner");
      const mineralIDs = Object.keys(short).map(Number).sort((a, b) => a - b);
      if (!mineralIDs.length || !miners.length || placements.miningOreScore(corpID, short) > 0) {
        out.ore = { need: false, candidates: [] };
      } else {
        const minFloor = Math.min(...miners.map((pilot) => Math.round(pilot.floor * 10)));
        const scored = [];
        for (const [key, entry] of Object.entries(scouted)) {
          const systemID = toId(key);
          const sec = secOf(systemID);
          if (sec === null || sec < minFloor) continue;
          const ores = entry.ore.map((typeID) => ({ typeID, score: Number(oreScore(typeID, short)) || 0 }))
            .filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.typeID - b.typeID);
          if (!ores.length) continue;
          scored.push({ systemID, score: ores[0].score, ores, jumps: distance(hqSystem, systemID) });
        }
        scored.sort((a, b) => b.score - a.score || a.jumps - b.jumps || a.systemID - b.systemID);
        // The largest shortfalls first, as ore-need placement names them.
        const mineralNames = [...mineralIDs].sort((a, b) => short[b] - short[a] || a - b).slice(0, 3)
          .map((typeID) => typeName(typeID)).join(", ");
        const candidates = [];
        for (const item of scored) {
          const found = candidateAt({
            systemID: item.systemID,
            role: "mining",
            newTitle: (station) => `Open an office at ${station}`,
            key: (stationID) => `ore:${stationID}:${mineralIDs.join(",")}`,
            reason: `${item.ores.slice(0, 3).map((ore) => typeName(ore.typeID)).join(", ")} there reprocess into ${mineralNames} the plans lack.${scoutFacts(scouted, item.systemID)}`,
            kind: "ore",
          });
          if (found) candidates.push(found);
        }
        out.ore = { need: true, candidates };
      }
    }

    // 3. deeper: three pilots of a class work 0.3 or more above their floor.
    {
      const groups = new Map();
      for (const pilot of pilots) {
        // A miner moved for ore works above its floor on purpose.
        if (pilot.waiting || pilot.coverLost || pilot.oreFor || !pilot.solarSystemID) continue;
        if (pilot.careerRole !== "miner" && pilot.careerRole !== "combat") continue;
        const key = `${pilot.careerRole}:${pilot.hullClass}:${pilot.stationID}`;
        const group = groups.get(key) || { ...pilot, count: 0 };
        group.count += 1;
        groups.set(key, group);
      }
      const wide = [];
      for (const group of groups.values()) {
        const base = secOf(group.solarSystemID);
        const floor = Math.round(group.floor * 10);
        if (base !== null && group.count >= DEEPER_MIN_PILOTS && base - floor >= DEEPER_MARGIN_TENTHS) wide.push({ ...group, base, floorTenths: floor });
      }
      wide.sort((a, b) => b.count - a.count || (b.base - b.floorTenths) - (a.base - a.floorTenths)
        || a.stationID - b.stationID || a.hullClass.localeCompare(b.hullClass));
      if (!wide.length) {
        out.deeper = { need: false, candidates: [] };
      } else {
        const candidates = [];
        // The largest group wins; the next ones only when it has no candidate.
        for (const group of wide) {
          const role = group.careerRole === "miner" ? "mining" : "combat";
          const found = [];
          for (const entry of within(group.solarSystemID, DEEPER_JUMPS)) {
            const sec = secOf(entry.systemID);
            if (sec === null || sec < group.floorTenths || sec > group.base - DEEPER_MARGIN_TENTHS) continue;
            found.push({ systemID: entry.systemID, sec, jumps: entry.jumps === null ? distance(group.solarSystemID, entry.systemID) : entry.jumps });
          }
          found.sort((a, b) => a.sec - b.sec || a.jumps - b.jumps || a.systemID - b.systemID);
          for (const item of found) {
            const name = systemNameOf(item.systemID);
            const noun = hullWords(group.hullClass);
            const reason = role === "combat"
              ? `${group.count} ${noun} pilots rat in ${showTenths(group.base)} (bounties ${ratBand(group.base / 10).text}). ${name} (${showTenths(item.sec)}) is within their floor: ${ratBand(item.sec / 10).text}.${scoutFacts(scouted, item.systemID)}`
              : `${group.count} ${noun} pilots mine in ${showTenths(group.base)}; ${name} (${showTenths(item.sec)}) is within their floor.${scoutFacts(scouted, item.systemID)}`;
            const candidate = candidateAt({
              systemID: item.systemID,
              role,
              newTitle: (station) => `Open ${role === "mining" ? "a mining base" : "a combat staging"} at ${station}`,
              key: (stationID) => `deeper:${stationID}:${group.hullClass}`,
              reason,
              kind: "deeper",
            });
            if (candidate) candidates.push(candidate);
          }
          if (candidates.length) break;
        }
        out.deeper = { need: true, candidates };
      }
    }

    // 4. haulers: the bottleneck of step 8b.
    if (input.bottleneck === undefined) {
      out.haulers = null;
    } else if (input.bottleneck && input.bottleneck.text) {
      out.haulers = {
        need: true,
        candidates: [{ kind: "haulers", key: "haulers:corp:haulers", title: "One more Hauler pilot", reason: String(input.bottleneck.text), stationID: null }],
      };
    } else {
      out.haulers = { need: false, candidates: [] };
    }
    return out;
  }

  // input: { bottleneck, minerals: [{ typeID, short }] | null }. Returns
  // [{ id, kind, title, reason, sinceMs, stationID }], one per kind at most.
  function evaluate(corporationID, input = {}) {
    const corpID = toId(corporationID);
    if (!corpID) return [];
    const state = load(corpID);
    const before = JSON.stringify(state);
    const at = now();
    const scouted = scouting ? scouting.fresh(corpID, SCOUT_MAX_AGE_MS) : {};
    const results = evaluateKinds(corpID, input, scouted);
    for (const kind of KINDS) {
      const result = results[kind];
      if (!result) continue;
      if (!result.need) {
        delete state.open[kind];
        delete state.pending[kind];
        delete state.reasonSince[kind];
        continue;
      }
      if (!state.reasonSince[kind]) state.reasonSince[kind] = at;
      const best = result.candidates.find((candidate) => !state.dismissed[candidate.key]) || null;
      const open = state.open[kind] || null;
      if (!best) {
        delete state.open[kind];
        delete state.pending[kind];
        continue;
      }
      const stillValid = open && result.candidates.find((candidate) => candidate.key === open.key && !state.dismissed[candidate.key]);
      if (open && !stillValid) delete state.open[kind];
      const current = state.open[kind] || null;
      if (current && current.key === best.key) {
        delete state.pending[kind];
        Object.assign(current, { title: best.title, reason: best.reason, stationID: best.stationID });
        continue;
      }
      // A candidate that is not open yet must have been the best for the hold
      // time itself, and the kind's reason must have held that long too.
      if (!state.pending[kind] || state.pending[kind].key !== best.key) state.pending[kind] = { key: best.key, firstSeenMs: at };
      if (at - state.pending[kind].firstSeenMs >= PROPOSAL_HOLD_MS && at - state.reasonSince[kind] >= PROPOSAL_HOLD_MS) {
        state.open[kind] = { key: best.key, id: idOf(best.key), sinceMs: at, title: best.title, reason: best.reason, stationID: best.stationID };
        delete state.pending[kind];
      }
    }
    // Written only when something changed: this runs on every planner refresh.
    if (JSON.stringify(state) !== before) save(corpID, state);
    return KINDS.filter((kind) => state.open[kind]).map((kind) => {
      const entry = state.open[kind];
      return { id: entry.id, kind, title: entry.title, reason: entry.reason, sinceMs: entry.sinceMs, stationID: entry.stationID || null };
    });
  }

  // Marks the open proposal with this id dismissed for good. false when no
  // proposal of the corp has that id.
  function dismiss(corporationID, id) {
    const corpID = toId(corporationID);
    const state = load(corpID);
    const kind = KINDS.find((name) => state.open[name] && state.open[name].id === String(id));
    if (!corpID || !kind) return false;
    state.dismissed[state.open[kind].key] = now();
    const keys = Object.keys(state.dismissed).sort((a, b) => state.dismissed[b] - state.dismissed[a]);
    for (const key of keys.slice(MAX_DISMISSED)) delete state.dismissed[key];
    delete state.open[kind];
    delete state.pending[kind];
    save(corpID, state);
    return true;
  }

  return Object.freeze({ evaluate, dismiss });
}

module.exports = { createProposals, PROPOSAL_HOLD_MS, KINDS, idOf };
