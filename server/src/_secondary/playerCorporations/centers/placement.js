"use strict";

// Operation centers (step 4a): where each miner and combat pilot is based.
// A pilot's base is the lowest-security center it survives in (by its hull
// class's security floor), shared evenly between centers within 0.1 of the
// lowest. A pilot with no safe base waits and the CEO is told why. Pure: all
// inputs are passed in, nothing is read or written here.
//
// Step 10 (ore-need placement): with oreNeedHeld (the corp's mineral shortfall
// has held for 2 hours, see basePlacement) a miner whose default base gives no
// ore the plans lack may go to another base it qualifies for that does. oreNeed
// is { [centerKey]: { score, ores: [name], minerals: [name] } }, or a function
// (center, floorTenths) -> that entry. At most half the miners (rounded up) are
// moved this way, and a moved miner (assignment.oreFor) stays while oreNeedHeld
// is still true, which basePlacement keeps until the shortfall has been gone
// for 2 hours.

const { shownSecurity, HULL_CLASSES, ROLES } = require("./operationCenters");

// Explorers and salvagers (step 5) are "secondary": they live at a base that
// already has a miner or a combat pilot (the HQ when none), floored by the
// combat table (floorKind), spread evenly per career.
const KINDS = Object.freeze({
  miner: Object.freeze({ kind: "mining", floorKind: "mining", role: "mining", index: 0, noun: ["miner", "miners"], base: "mining" }),
  combat: Object.freeze({ kind: "combat", floorKind: "combat", role: "combat", index: 1, noun: ["combat pilot", "combat pilots"], base: "combat" }),
  explorer: Object.freeze({ kind: "explorer", floorKind: "combat", secondary: true, index: 2, noun: ["explorer", "explorers"], base: "explorer" }),
  logistics: Object.freeze({ kind: "logistics", floorKind: "combat", secondary: true, index: 3, noun: ["salvager", "salvagers"], base: "salvager" }),
});

// Item 87 A2 (coord final decision 87-B): Mining Logistics and Combat
// Logistics are second-ship subs of the miner and combat careers. The Centers
// role chip on a center says it keeps logistics pilots; its minimum is how
// many (0 = none). Placement picks that many members of the career, so a
// logistics pilot is a miner or combat pilot on hauling duty - it keeps its
// career and its own ship, and its second ship flies the hauls.
const LOGISTICS_TRACKS = Object.freeze({
  miner: Object.freeze({ role: "miningLogistics", base: "Mining Logistics", noun: ["Mining Logistics pilot", "Mining Logistics pilots"] }),
  combat: Object.freeze({ role: "combatLogistics", base: "Combat Supply Hauler", noun: ["Combat Supply Hauler pilot", "Combat Supply Hauler pilots"] }),
});
const CLASS_NAMES = Object.freeze({
  mining_frigate: ["mining frigate", "mining frigates"],
  barge: ["barge", "barges"],
  exhumer: ["exhumer", "exhumers"],
  industrial_command: ["industrial command ship", "industrial command ships"],
  frigate: ["frigate", "frigates"],
  destroyer: ["destroyer", "destroyers"],
  cruiser: ["cruiser", "cruisers"],
  battlecruiser: ["battlecruiser", "battlecruisers"],
  battleship: ["battleship", "battleships"],
});
const WAITING_SEARCH_JUMPS = 10;
const BLOCKER_CODE = "CENTER_NO_SAFE_BASE";
const COVER_LOST_CODE = "CENTER_COVER_LOST";
const EMPTY_QUALIFIED_CODE = "CENTER_EMPTY_QUALIFIED";
// Step 9: at a covered mining base a miner is floored by the next sturdier
// mining class ("one hull class deeper"); industrial_command keeps its own.
const COVER_NEXT_CLASS = Object.freeze({
  mining_frigate: "barge",
  barge: "exhumer",
  exhumer: "industrial_command",
  industrial_command: "industrial_command",
});

const tenths = (security) => Math.round(shownSecurity(security) * 10);
const showTenths = (value) => ((value || 0) / 10).toFixed(1);
const toId = (value) => Math.trunc(Number(value)) || 0;
const MAX_MINIMUM = 999;

// The corp's stored pilot distribution, as placePilots reads it: mode auto or
// even (default auto, Q7) and per-center role minima, whole 0..999. A row
// without the field places exactly as it did before the field existed.
function normalizeDistribution(input) {
  const record = input && typeof input === "object" ? input : {};
  const mode = record.mode === "even" ? "even" : "auto";
  const overrides = {};
  const stored = record.overrides && typeof record.overrides === "object" ? record.overrides : {};
  for (const key of Object.keys(stored)) {
    const row = stored[key];
    if (!row || typeof row !== "object") continue;
    const clean = {};
    for (const role of ROLES) {
      const value = Math.trunc(Number(row[role]) || 0);
      if (value > 0 && value <= MAX_MINIMUM) clean[role] = value;
    }
    if (Object.keys(clean).length) overrides[key] = clean;
  }
  return { mode, overrides };
}

// A stable number per career and class, so the mail-once key never changes.
function blockerTypeID(careerRole, hullClass) {
  const career = KINDS[careerRole];
  const classIndex = career ? HULL_CLASSES[career.floorKind].indexOf(hullClass) : -1;
  return 1_000_000 + (career ? career.index : 9) * 100 + Math.max(0, classIndex);
}

// The floor (in tenths) a miner of hullClass meets at a covered base: the next
// sturdier class's floor, never above its own. null when the table has none.
function coverFloorTenths(miningFloors, hullClass) {
  const own = miningFloors ? miningFloors[hullClass] : undefined;
  const next = miningFloors ? miningFloors[COVER_NEXT_CLASS[hullClass]] : undefined;
  if (!Number.isFinite(own)) return null;
  return Math.round((Number.isFinite(next) ? Math.min(own, next) : own) * 10);
}

function plural(count, forms) {
  return forms[count === 1 ? 0 : 1];
}

function placePilots(input = {}) {
  const {
    members = [], centers = [], floors = {}, classOf, hqStationID = 0, systemsWithin, securityOf,
  } = input;
  const jumps = typeof input.jumps === "function" ? input.jumps : () => NaN;
  const stationsInSystem = typeof input.stationsInSystem === "function" ? input.stationsInSystem : () => [];
  const systemNameOf = typeof input.systemNameOf === "function" ? input.systemNameOf : (id) => String(id);
  const onOp = typeof input.onOp === "function" ? input.onOp : () => false;
  const oreNeedHeld = input.oreNeedHeld === true;
  const oreNeed = input.oreNeed || {};
  const distribution = normalizeDistribution(input.distribution);
  // (member) -> whether the member has an active hull (explorers and salvagers
  // with a hull of no class go to the HQ; with no hull they keep their base).
  const hasHull = typeof input.hasHull === "function" ? input.hasHull : () => true;
  // The saved assignments of the last round: a pilot placement leaves alone
  // (an op holds it, or it has no usable hull) keeps its own.
  const previous = input.previous && typeof input.previous === "object" ? input.previous : {};
  if (typeof classOf !== "function") throw new TypeError("placePilots requires classOf");
  if (typeof systemsWithin !== "function") throw new TypeError("placePilots requires systemsWithin");
  if (typeof securityOf !== "function") throw new TypeError("placePilots requires securityOf");

  const assignments = {};
  const skipped = [];
  const hq = centers.find((center) => center.isHQ) || null;
  const hqStation = toId(hqStationID) || (hq ? toId(hq.stationID) : 0);

  const distance = (from, to) => {
    if (!from || !to) return Infinity;
    let value = NaN;
    try {
      value = Number(jumps(from, to));
    } catch (_) {
      value = NaN;
    }
    return Number.isFinite(value) ? value : Infinity;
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
  const systemTenths = (systemID) => {
    let raw = NaN;
    try {
      raw = Number(securityOf(systemID));
    } catch (_) {
      raw = NaN;
    }
    return Number.isNaN(raw) ? null : tenths(raw);
  };

  // Of a list of centers, the ones at the floor whose radius has a system at
  // it (qualified), and the ones at the floor whose radius has none.
  // floorFor: a number, or (center) -> the floor in tenths at that center.
  function qualify(list, floorFor) {
    const qualified = [];
    const radiusShort = [];
    for (const center of list) {
      const floorTenths = typeof floorFor === "function" ? floorFor(center) : floorFor;
      if (center.security === null || center.security === undefined || tenths(center.security) < floorTenths) continue;
      const systems = [{ systemID: toId(center.solarSystemID) }, ...within(center.solarSystemID, center.radius)];
      const hasSafe = systems.some((entry) => {
        const value = systemTenths(entry.systemID);
        return value !== null && value >= floorTenths;
      });
      (hasSafe ? qualified : radiusShort).push(center);
    }
    return { qualified, radiusShort };
  }

  // Per kind and floor: the centers that qualify, and the ones that qualified on
  // security but whose radius has no system at the floor.
  const candidateCache = new Map();
  // coverTenths (miners, step 9): the floor at a covered base; null for none.
  function candidatesFor(career, floorTenths, coverTenths = null) {
    const key = `${career.role}:${floorTenths}:${coverTenths}`;
    if (candidateCache.has(key)) return candidateCache.get(key);
    const result = qualify(centers.filter((center) => center.roles && center.roles.includes(career.role)
      && !center.lost && !center.decommissioned && !center.reinforced),
    coverTenths === null ? floorTenths : (center) => (coverOf(center) ? coverTenths : floorTenths));
    candidateCache.set(key, result);
    return result;
  }

  // Where a pilot with no safe base waits: a station in the system nearest the
  // HQ whose security meets the floor, else the HQ.
  const waitingCache = new Map();
  function waitingPlace(floorTenths) {
    if (waitingCache.has(floorTenths)) return waitingCache.get(floorTenths);
    const hqSystem = hq ? toId(hq.solarSystemID) : 0;
    const atHq = { stationID: hqStation, solarSystemID: hqSystem, stationName: hq ? hq.stationName : null };
    let place = atHq;
    if (hqSystem) {
      const hqValue = systemTenths(hqSystem);
      if (!(hqValue !== null && hqValue >= floorTenths)) {
        const ring = [{ systemID: hqSystem, jumps: 0 }, ...within(hqSystem, WAITING_SEARCH_JUMPS)]
          .map((entry) => ({ ...entry, jumps: entry.jumps === null ? distance(hqSystem, entry.systemID) : entry.jumps }))
          .sort((a, b) => a.jumps - b.jumps || a.systemID - b.systemID);
        for (const entry of ring) {
          const value = systemTenths(entry.systemID);
          if (value === null || value < floorTenths) continue;
          let stations = [];
          try {
            stations = (stationsInSystem(entry.systemID) || []).filter((station) => toId(station && station.stationID));
          } catch (_) {
            stations = [];
          }
          if (!stations.length) continue;
          stations.sort((a, b) => toId(a.stationID) - toId(b.stationID));
          place = {
            stationID: toId(stations[0].stationID),
            solarSystemID: entry.systemID,
            stationName: stations[0].stationName ? String(stations[0].stationName) : null,
          };
          break;
        }
      }
    }
    waitingCache.set(floorTenths, place);
    return place;
  }

  // Player structures S3: a structure under attack (reinforced) is no base.
  const usable = (center) => !center.lost && !center.decommissioned && !center.reinforced;
  const nameOf = (center) => center.stationName || center.systemName || String(center.stationID);
  // Step 9: guards per mining base (see below) and which bases are covered.
  // guardInfo: stationID -> { center, wanted, present, heldSlots }.
  const guardInfo = new Map();
  for (const center of centers) {
    if (usable(center) && center.roles && center.roles.includes("mining") && toId(center.guards) > 0
      && center.security !== null && center.security !== undefined) {
      guardInfo.set(toId(center.stationID), { center, wanted: toId(center.guards), present: 0, heldSlots: 0 });
    }
  }
  const stagings = centers.filter((center) => usable(center) && center.roles && center.roles.includes("combat"))
    .sort((a, b) => toId(a.stationID) - toId(b.stationID))
    .map((center) => ({
      center,
      systems: new Set([toId(center.solarSystemID), ...within(center.solarSystemID, center.radius)
        .filter((entry) => entry.jumps === null || entry.jumps <= Number(center.radius)).map((entry) => entry.systemID)]),
    }));
  // Another center's combat staging whose radius holds the base's system, or
  // null. A center's own staging role does not cover it: the default center
  // has every role, which would lower every miner's floor everywhere.
  const stagingOf = (center) => {
    const found = stagings.find((entry) => toId(entry.center.stationID) !== toId(center.stationID)
      && entry.systems.has(toId(center.solarSystemID)));
    return found ? found.center : null;
  };
  const guardsFull = (center) => {
    const info = guardInfo.get(toId(center.stationID));
    return Boolean(info && info.present >= info.wanted);
  };
  // { by: "staging", staging } | { by: "guards" } | null for a mining base.
  // Guards are placed before this is asked (staging cover does not need them).
  function coverOf(center) {
    const staging = stagingOf(center);
    if (staging) return { by: "staging", staging };
    return guardsFull(center) ? { by: "guards" } : null;
  }

  // Logistics duty (A2, coord final decision 87-B): the Centers role says a
  // center keeps logistics pilots; its minimum says how many. The members are
  // picked from the career's own pool - already based there first, then the
  // nearest, then by character ID - and are not placed by the career pass.
  const logisticsDuty = new Map(); // characterID -> { center, track, wanted }
  const stationOfMember = (member) => ({
    stationID: toId(member.movement && member.movement.toStationID) || toId(member.homeStationID),
    systemID: toId(member.movement && member.movement.toStationID ? member.movement.toSystemID : member.homeSystemID),
  });
  for (const careerRole of Object.keys(LOGISTICS_TRACKS)) {
    const track = LOGISTICS_TRACKS[careerRole];
    const withRole = centers.filter((center) => usable(center) && center.roles && center.roles.includes(track.role));
    if (!withRole.length) continue;
    const minima = [];
    for (const center of withRole) {
      const row = distribution.overrides[center.key];
      const wanted = row ? Math.trunc(Number(row[track.role]) || 0) : 0;
      if (wanted > 0) minima.push([toId(center.stationID), wanted]);
    }
    if (!minima.length) continue;
    const remaining = new Set(members.filter((member) => member && (member.state === undefined || member.state === "active")
      && member.careerRole === careerRole && !onOp(member)));
    minima.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    for (const [stationID, wanted] of minima) {
      const center = centers.find((candidate) => toId(candidate.stationID) === stationID);
      if (!center) continue;
      const here = (member) => (stationOfMember(member).stationID === stationID ? 0 : 1);
      const far = (member) => distance(stationOfMember(member).systemID, toId(center.solarSystemID));
      const eligible = [...remaining].sort((a, b) => here(a) - here(b) || far(a) - far(b) || toId(a.characterID) - toId(b.characterID));
      for (const member of eligible.slice(0, wanted)) {
        remaining.delete(member);
        logisticsDuty.set(toId(member.characterID), { center, track, wanted });
      }
    }
  }

  let placed = [];
  // Explorers and salvagers: placed after the miners and combat pilots.
  const placedSecondary = [];
  // Secondary pilots whose hull has a group but no class: kept at the HQ.
  const noClass = [];
  // Pilots placement leaves alone this round: they keep their base.
  const held = [];
  for (const member of members) {
    if (!member || (member.state !== undefined && member.state !== "active")) continue;
    if (logisticsDuty.has(toId(member.characterID))) continue;
    const career = KINDS[member.careerRole];
    if (!career) continue;
    // classOf looks at the member's active hull itself.
    const cls = classOf(member);
    if (career.secondary) {
      if (onOp(member)) {
        skipped.push(toId(member.characterID));
        held.push({ member, career });
        continue;
      }
      if (!cls) {
        // No hull at all: it keeps its base. A hull of no known class: the HQ.
        if (hasHull(member)) noClass.push({ member, career });
        else held.push({ member, career });
        continue;
      }
    } else {
      if (!cls) {
        held.push({ member, career });
        continue;
      }
      if (onOp(member)) {
        skipped.push(toId(member.characterID));
        held.push({ member, career });
        continue;
      }
    }
    const floor = floors && floors[career.floorKind] ? floors[career.floorKind][cls.hullClass] : undefined;
    if (!Number.isFinite(floor)) {
      held.push({ member, career });
      continue;
    }
    (career.secondary ? placedSecondary : placed).push({ member, career, cls, floorTenths: Math.round(floor * 10) });
  }
  const byCharacter = (a, b) => toId(a.member.characterID) - toId(b.member.characterID);
  placed.sort(byCharacter);
  placedSecondary.sort(byCharacter);

  // Pilots per base, per kind. Pilots whose current base is already in their
  // group are counted first.
  const counts = new Map();
  const countKey = (career, stationID) => `${career.kind}:${stationID}`;
  const countOf = (career, stationID) => counts.get(countKey(career, stationID)) || 0;
  const bump = (career, stationID, delta) => counts.set(countKey(career, stationID), countOf(career, stationID) + delta);
  // Where a pilot lives now: where it is headed while it travels (relocating,
  // or its pod flying to its base), else where it is based.
  const currentOf = (member) => {
    const moving = Boolean(member.movement && toId(member.movement.toStationID));
    return {
      stationID: toId(moving ? member.movement.toStationID : member.homeStationID),
      systemID: toId(moving ? member.movement.toSystemID : member.homeSystemID),
    };
  };

  // Held pilots keep their saved base and still fill it, so a pilot losing its
  // ship or flying an op does not make its base look emptier and move another
  // pilot in. One still waiting for a safe base keeps its blocker.
  const blockerGroups = new Map();
  // Bases that have a miner or a combat pilot now (explorers and salvagers follow).
  const occupied = new Set();
  for (const { member, career } of held) {
    const characterID = toId(member.characterID);
    const kept = previous[characterID] || null;
    // Player structures S3: a held pilot whose saved base is now lost or under
    // attack goes back to the HQ rather than stay placed there (it has no hull
    // class or floor to place by). A base merely decommissioned stays as it was.
    const keptCenter = kept ? centers.find((center) => toId(center.stationID) === toId(kept.stationID)) : null;
    if (keptCenter && (keptCenter.lost || keptCenter.reinforced) && !keptCenter.isHQ && hqStation) {
      assignments[characterID] = {
        stationID: hqStation,
        solarSystemID: hq ? toId(hq.solarSystemID) : 0,
        stationName: hq ? hq.stationName : null,
        waiting: false,
        reason: `${nameOf(keptCenter)} ${keptCenter.lost ? "is not usable" : "is under attack"}; kept at the HQ until it is back.`,
      };
      bump(career, hqStation, 1);
      if (!career.secondary) occupied.add(hqStation);
      continue;
    }
    if (kept) {
      assignments[characterID] = kept;
      // A guard that cannot fly now keeps its slot but is not present.
      const slot = guardInfo.get(toId(kept.guardOf));
      if (slot && slot.heldSlots < slot.wanted) slot.heldSlots += 1;
      // A miner docked for lost guards still sits at its base.
      if (kept.waiting === true && !kept.coverLost) {
        if (kept.careerRole === member.careerRole && kept.hullClass) {
          const key = `${member.careerRole}:${kept.hullClass}`;
          blockerGroups.set(key, (blockerGroups.get(key) || 0) + 1);
        }
        continue;
      }
    }
    const stationID = kept ? toId(kept.stationID) : currentOf(member).stationID;
    if (stationID) {
      bump(career, stationID, 1);
      if (!career.secondary) occupied.add(stationID);
    }
  }

  // Spreads the pilots of one list over their groups, as 4a does: a pilot
  // stays where it is while that base is at most one pilot above the emptiest.
  function prepare(list, groupOf) {
    for (const entry of list) {
      const group = groupOf(entry);
      if (!group || !group.length) continue;
      entry.group = group;
      entry.current = currentOf(entry.member);
      if (entry.group.some((center) => toId(center.stationID) === entry.current.stationID)) {
        bump(entry.career, entry.current.stationID, 1);
        entry.counted = true;
      }
    }
  }

  function waitFor(entry, clause) {
    const { member, cls, floorTenths } = entry;
    const place = waitingPlace(floorTenths);
    const where = place.solarSystemID ? systemNameOf(place.solarSystemID) : (place.stationName || "the HQ");
    assignments[toId(member.characterID)] = {
      stationID: place.stationID,
      solarSystemID: place.solarSystemID,
      stationName: place.stationName,
      waiting: true,
      // What it waits as, so a carried-over hold keeps its blocker.
      careerRole: member.careerRole,
      hullClass: cls.hullClass,
      reason: `No safe base: ${clause}. Waiting in ${where}.`,
    };
    const key = `${member.careerRole}:${cls.hullClass}`;
    blockerGroups.set(key, (blockerGroups.get(key) || 0) + 1);
  }

  function choose(entry) {
    const { member, career, group, current } = entry;
    const min = Math.min(...group.map((center) => countOf(career, toId(center.stationID))));
    const inGroup = group.some((center) => toId(center.stationID) === current.stationID);
    let chosen = null;
    if (inGroup && countOf(career, current.stationID) <= min + 1) {
      chosen = group.find((center) => toId(center.stationID) === current.stationID);
    } else {
      if (entry.counted) bump(career, current.stationID, -1);
      const emptiest = Math.min(...group.map((center) => countOf(career, toId(center.stationID))));
      const tied = group.filter((center) => countOf(career, toId(center.stationID)) === emptiest);
      tied.sort((a, b) => distance(current.systemID, toId(a.solarSystemID)) - distance(current.systemID, toId(b.solarSystemID))
        || toId(a.stationID) - toId(b.stationID));
      chosen = tied[0];
      bump(career, toId(chosen.stationID), 1);
    }
    return chosen;
  }

  const hullNameOf = (entry) => entry.cls.hullName || (CLASS_NAMES[entry.cls.hullClass] || [entry.cls.hullClass])[0];
  const classNameOf = (entry) => (CLASS_NAMES[entry.cls.hullClass] || [entry.cls.hullClass])[0];

  // ---- pilot distribution (Q1-Q8) ------------------------------------
  // mode "auto" (the lowest-security bases, today) or "even" (every base the
  // hull survives in), and per-center per-role minimums, kept in both modes.
  const mode = distribution.mode;
  const minimumsBy = new Map();
  function minimumsFor(career) {
    if (minimumsBy.has(career.role)) return minimumsBy.get(career.role);
    const map = new Map();
    for (const center of centers) {
      if (!usable(center) || !center.roles || !center.roles.includes(career.role)) continue;
      const row = distribution.overrides[center.key];
      const wanted = row ? Math.trunc(Number(row[career.role]) || 0) : 0;
      if (wanted > 0) map.set(toId(center.stationID), wanted);
    }
    minimumsBy.set(career.role, map);
    return map;
  }
  const minimumAt = (career, stationID) => minimumsFor(career).get(toId(stationID)) || 0;
  const centerByStation = (stationID) => centers.find((center) => toId(center.stationID) === toId(stationID)) || null;

  // R14 (guard fill): the pilots a combat center's minimum needs are not taken
  // as guards, so filling guards can never drop an overridden center below its
  // minimum. Smallest target first (Q3); the pilots already there go first.
  const reservedForMinimums = new Set();
  const combatMins = minimumsFor(KINDS.combat);
  if (combatMins.size) {
    for (const [stationID, wanted] of [...combatMins.entries()].sort((a, b) => a[1] - b[1] || a[0] - b[0])) {
      const need = wanted - countOf(KINDS.combat, stationID);
      if (need <= 0) continue;
      const eligible = placed.filter((entry) => entry.career.kind === "combat" && !reservedForMinimums.has(entry)
        && candidatesFor(entry.career, entry.floorTenths, null).qualified.some((center) => toId(center.stationID) === stationID));
      const here = (entry) => (currentOf(entry.member).stationID === stationID ? 0 : 1);
      eligible.sort((a, b) => here(a) - here(b) || byCharacter(a, b));
      for (const entry of eligible.slice(0, need)) reservedForMinimums.add(entry);
    }
  }

  // Step 9, guards first: each guarded mining base takes that many combat
  // pilots who survive there (floor at or under its shown security), the ones
  // already based there first, then the smallest margin. A pilot guards one
  // base. Lowest-security bases choose first, as they have the fewest fits.
  const guardPool = placed.filter((entry) => entry.career.kind === "combat");
  const guarding = new Set();
  const byBase = [...guardInfo.values()].sort((a, b) => tenths(a.center.security) - tenths(b.center.security)
    || toId(a.center.stationID) - toId(b.center.stationID));
  for (const info of byBase) {
    const { center } = info;
    const stationID = toId(center.stationID);
    const securityTenths = tenths(center.security);
    const slots = info.wanted - info.heldSlots;
    const eligible = guardPool.filter((entry) => !guarding.has(entry) && !reservedForMinimums.has(entry) && entry.floorTenths <= securityTenths);
    const here = (entry) => (currentOf(entry.member).stationID === stationID ? 0 : 1);
    eligible.sort((a, b) => here(a) - here(b) || (securityTenths - a.floorTenths) - (securityTenths - b.floorTenths) || byCharacter(a, b));
    for (const entry of eligible.slice(0, Math.max(0, slots))) {
      guarding.add(entry);
      info.present += 1;
      bump(entry.career, stationID, 1);
      occupied.add(stationID);
      assignments[toId(entry.member.characterID)] = {
        stationID,
        solarSystemID: toId(center.solarSystemID),
        stationName: center.stationName || null,
        waiting: false,
        guardOf: stationID,
        reason: `Guards ${nameOf(center)}'s miners (${info.heldSlots + info.present} of ${info.wanted}).`,
      };
    }
  }
  placed = placed.filter((entry) => !guarding.has(entry));

  // Miners: the floor at a covered base is one class deeper (coverFloor).
  const docked = new Map();
  const dockedAt = (center) => docked.set(toId(center.stationID), (docked.get(toId(center.stationID)) || 0) + 1);
  const centerAt = (stationID) => centers.find((center) => toId(center.stationID) === toId(stationID));
  const dockedReason = (center, info) => `Docked: ${nameOf(center)} has ${info.present} of ${info.wanted} guards`;
  const shortInfo = (center) => {
    const info = center ? guardInfo.get(toId(center.stationID)) : null;
    return info && info.present < info.wanted && !stagingOf(center) ? info : null;
  };
  for (const entry of placed) {
    entry.coverTenths = null;
    if (entry.career.kind !== "mining") continue;
    const lowered = coverFloorTenths(floors && floors.mining, entry.cls.hullClass);
    entry.coverTenths = lowered === null ? entry.floorTenths : Math.min(lowered, entry.floorTenths);
  }
  // Guards lost: a miner that only the guards' cover let into its base docks
  // and waits there until the guards are full again.
  placed = placed.filter((entry) => {
    if (entry.career.kind !== "mining") return true;
    const kept = previous[toId(entry.member.characterID)];
    if (!kept || kept.coverDependent !== true || kept.coverBy !== "guards") return true;
    const info = shortInfo(centerAt(kept.stationID));
    if (!info || qualify([info.center], entry.floorTenths).qualified.length) return true;
    const { center } = info;
    bump(entry.career, toId(center.stationID), 1);
    occupied.add(toId(center.stationID));
    dockedAt(center);
    assignments[toId(entry.member.characterID)] = {
      stationID: toId(center.stationID),
      solarSystemID: toId(center.solarSystemID),
      stationName: center.stationName || null,
      waiting: true,
      coverDependent: true,
      coverBy: "guards",
      coverLost: true,
      reason: dockedReason(center, info),
    };
    return false;
  });

  // The mode's group for one pilot: every base its hull survives in (even,
  // Q1), or the lowest-security bases within 0.1 (auto, today).
  function groupFor(entry) {
    const { qualified } = candidatesFor(entry.career, entry.floorTenths, entry.coverTenths);
    entry.qualified = qualified;
    if (!qualified.length) return null;
    if (mode === "even") return qualified;
    const best = Math.min(...qualified.map((center) => tenths(center.security)));
    return qualified.filter((center) => tenths(center.security) <= best + 1);
  }

  function waitClause(entry) {
    const { radiusShort } = candidatesFor(entry.career, entry.floorTenths, entry.coverTenths);
    const floorText = showTenths(entry.floorTenths);
    return radiusShort.length
      ? radiusShort.map((center) => `${center.systemName || center.stationName}'s ${center.radius}-jump radius has no system at ${floorText} or above`).join("; ")
      : `no ${entry.career.base} base at ${floorText} or above has a system at ${floorText} or above in its radius`;
  }

  // Step 10: miners moved for ore. Ones moved before come first, so the cap
  // keeps them.
  const stickyOf = (entry) => (entry.career.kind === "mining" && (previous[toId(entry.member.characterID)] || {}).oreFor === true ? 1 : 0);
  const oreCap = Math.ceil(placed.filter((entry) => entry.career.kind === "mining").length / 2);
  let oreMoved = 0;
  const oreAt = (center, entry) => {
    const floorTenths = coverOf(center) && entry.coverTenths !== null ? entry.coverTenths : entry.floorTenths;
    const found = typeof oreNeed === "function" ? oreNeed(center, floorTenths) : oreNeed[center.key];
    return found && Number(found.score) > 0 ? found : null;
  };
  // { center, text } when the miner's default base gives no needed ore and
  // another base it qualifies for does (or it was moved before and the need
  // has just gone); null to keep the default.
  function oreMove(entry, chosen) {
    if (!oreNeedHeld || entry.career.kind !== "mining" || oreAt(chosen, entry) || oreMoved >= oreCap) return null;
    // R14: an ore move never takes an overridden center below its minimum.
    if (countOf(entry.career, toId(chosen.stationID)) - 1 < minimumAt(entry.career, chosen.stationID)) return null;
    const kept = previous[toId(entry.member.characterID)] || {};
    const options = candidatesFor(entry.career, entry.floorTenths, entry.coverTenths).qualified
      .filter((center) => toId(center.stationID) !== toId(chosen.stationID));
    const scored = options.map((center) => ({ center, need: oreAt(center, entry) })).filter((item) => item.need);
    if (scored.length) {
      const here = (item) => (toId(item.center.stationID) === toId(kept.stationID) ? 0 : 1);
      scored.sort((a, b) => b.need.score - a.need.score || here(a) - here(b)
        || countOf(entry.career, toId(a.center.stationID)) - countOf(entry.career, toId(b.center.stationID))
        || toId(a.center.stationID) - toId(b.center.stationID));
      const { center, need } = scored[0];
      return { center, text: `Mines ${need.ores.join(", ")} for the ${need.minerals.join(", ")} the plans lack` };
    }
    // The shortfall is gone for now: a miner moved for ore stays put.
    const stay = kept.oreFor === true ? options.find((center) => toId(center.stationID) === toId(kept.stationID)) : null;
    return stay ? { center: stay, text: String(kept.oreText || "Mines the ore the plans lacked"), sticky: true } : null;
  }

  const orderedBy = (list) => (oreNeedHeld ? [...list].sort((a, b) => stickyOf(b) - stickyOf(a) || byCharacter(a, b)) : list);

  // One placed pilot's assignment. minimumWanted is the base's minimum when a
  // minimum fixed it (0 for a pilot that followed the mode).
  function assignAt(entry, chosen, ore, minimumWanted) {
    const { member, career, floorTenths } = entry;
    // Placed only because of cover: it would not survive here at its own floor.
    const cover = entry.coverTenths !== null ? coverOf(chosen) : null;
    const dependent = Boolean(cover) && !candidatesFor(career, floorTenths, null).qualified
      .some((center) => toId(center.stationID) === toId(chosen.stationID));
    const coverText = !dependent ? "" : cover.by === "staging"
      ? ` (covered by ${nameOf(cover.staging)}'s combat staging)` : " (covered by guards)";
    const name = `${chosen.systemName || chosen.stationName} (${showTenths(tenths(chosen.security))})`;
    let reason;
    if (ore) reason = `${ore.text}: ${name}${coverText}.`;
    else if (minimumWanted) {
      reason = `At least ${minimumWanted} ${plural(minimumWanted, career.noun)} stay${minimumWanted === 1 ? "s" : ""} here: ${name}${coverText}.`;
    } else if (mode === "even") {
      const others = (entry.target || entry.group).length - 1;
      reason = `Even split: ${name}${others > 0 ? `, shared with ${others} other ${plural(others, ["base", "bases"])}` : ""}${coverText}.`;
    } else if (entry.group.some((center) => toId(center.stationID) === toId(chosen.stationID))) {
      const others = entry.group.length - 1;
      const shared = others > 0 ? `, shared with ${others} other ${plural(others, ["base", "bases"])} within 0.1` : "";
      reason = `Lowest-security ${career.base} base its ${hullNameOf(entry)} (${classNameOf(entry)}, floor ${showTenths(dependent ? entry.coverTenths : floorTenths)}) survives: ${name}${shared}${coverText}.`;
    } else {
      reason = `Auto: the lowest-security bases keep their minimums; ${name}${coverText}.`;
    }
    occupied.add(toId(chosen.stationID));
    assignments[toId(member.characterID)] = {
      stationID: toId(chosen.stationID),
      solarSystemID: toId(chosen.solarSystemID),
      stationName: chosen.stationName || null,
      waiting: false,
      ...(dependent ? { coverDependent: true, coverBy: cover.by } : {}),
      ...(ore ? { oreFor: true, oreText: ore.text } : {}),
      reason,
    };
  }

  // No minimum for this role: today's placement, with the mode's group.
  function placeWithChoose(list) {
    prepare(list, groupFor);
    for (const entry of orderedBy(list)) {
      if (!entry.group) { waitFor(entry, waitClause(entry)); continue; }
      let chosen = choose(entry);
      const ore = oreMove(entry, chosen);
      if (ore) {
        // choose() left the pilot counted at its pick: count it at the new base.
        bump(entry.career, toId(chosen.stationID), -1);
        bump(entry.career, toId(ore.center.stationID), 1);
        chosen = ore.center;
        oreMoved += 1;
      }
      assignAt(entry, chosen, ore, 0);
    }
  }

  // This role has minimums: fill them first, smallest target first (Q3),
  // then the rest follow the mode; with every base overridden they top up the
  // least filled (Q4). A minimum is a minimum in both modes (Q2).
  function placeWithMinimums(list) {
    const career = list[0].career;
    const ordered = orderedBy(list);
    const remaining = new Set(list);
    const fixed = new Map();
    for (const entry of ordered) {
      entry.group = groupFor(entry);
      if (!entry.group) {
        waitFor(entry, waitClause(entry));
        remaining.delete(entry);
      }
    }
    for (const [stationID, wanted] of [...minimumsFor(career).entries()].sort((a, b) => a[1] - b[1] || a[0] - b[0])) {
      const need = wanted - countOf(career, stationID);
      const center = need > 0 ? centerByStation(stationID) : null;
      if (!center) continue;
      const eligible = [...remaining].filter((entry) => entry.qualified.some((candidate) => toId(candidate.stationID) === stationID));
      const here = (entry) => (currentOf(entry.member).stationID === stationID ? 0 : 1);
      const far = (entry) => distance(currentOf(entry.member).systemID, toId(center.solarSystemID));
      eligible.sort((a, b) => here(a) - here(b) || far(a) - far(b) || byCharacter(a, b));
      for (const entry of eligible.slice(0, need)) {
        remaining.delete(entry);
        fixed.set(entry, { stationID, wanted });
        bump(career, stationID, 1);
      }
    }
    const overridden = (center) => minimumAt(career, center.stationID) > 0;
    // Leftovers go to bases without a minimum first (Q4), in the mode's
    // group; with none left they top up the least filled.
    function targetFor(entry) {
      let target = entry.group.filter((center) => !overridden(center));
      if (!target.length) target = entry.qualified.filter((center) => !overridden(center));
      return target.length ? target : entry.qualified;
    }
    function leftover(entry) {
      const target = targetFor(entry);
      entry.target = target;
      const current = currentOf(entry.member);
      const lowest = Math.min(...target.map((center) => countOf(career, toId(center.stationID))));
      const here = target.find((center) => toId(center.stationID) === current.stationID);
      if (here && countOf(career, current.stationID) <= lowest + 1) return here;
      const tied = target.filter((center) => countOf(career, toId(center.stationID)) === lowest);
      tied.sort((a, b) => distance(current.systemID, toId(a.solarSystemID)) - distance(current.systemID, toId(b.solarSystemID))
        || toId(a.stationID) - toId(b.stationID));
      return tied[0];
    }
    for (const entry of ordered) {
      const at = fixed.get(entry);
      if (!at && !entry.group) continue;
      let chosen = at ? centerByStation(at.stationID) : leftover(entry);
      if (!at) bump(career, toId(chosen.stationID), 1);
      const ore = oreMove(entry, chosen);
      if (ore) {
        bump(career, toId(chosen.stationID), -1);
        bump(career, toId(ore.center.stationID), 1);
        chosen = ore.center;
        oreMoved += 1;
      }
      assignAt(entry, chosen, ore, at ? at.wanted : 0);
    }
  }

  for (const careerRole of ["miner", "combat"]) {
    const kind = careerRole === "miner" ? "mining" : "combat";
    const list = placed.filter((entry) => entry.career.kind === kind);
    if (!list.length) continue;
    if (minimumsFor(list[0].career).size) placeWithMinimums(list);
    else placeWithChoose(list);
  }

  // Explorers and salvagers (step 5): the bases that have a miner or a combat
  // pilot now (the HQ when none), where the hull's combat floor is met and the
  // radius has a system at it; spread evenly per career.
  let pool = centers.filter((center) => occupied.has(toId(center.stationID)) && usable(center));
  if (!pool.length && hq && usable(hq)) pool = [hq];
  const poolCache = new Map();
  function poolFor(floorTenths) {
    if (!poolCache.has(floorTenths)) poolCache.set(floorTenths, qualify(pool, floorTenths));
    return poolCache.get(floorTenths);
  }

  prepare(placedSecondary, (entry) => poolFor(entry.floorTenths).qualified);

  for (const entry of placedSecondary) {
    const { member, career, floorTenths } = entry;
    if (!entry.group) {
      const { radiusShort } = poolFor(floorTenths);
      const floorText = showTenths(floorTenths);
      const clause = radiusShort.length
        ? radiusShort.map((center) => `${center.systemName || center.stationName}'s ${center.radius}-jump radius has no system at ${floorText} or above`).join("; ")
        : `no base with a miner or a combat pilot (or the HQ) is at ${floorText} or above`;
      waitFor(entry, clause);
      continue;
    }
    const { group } = entry;
    const chosen = choose(entry);
    const others = group.length - 1;
    const shared = others > 0 ? `, shared with ${others} other ${plural(others, ["base", "bases"])}` : "";
    assignments[toId(member.characterID)] = {
      stationID: toId(chosen.stationID),
      solarSystemID: toId(chosen.solarSystemID),
      stationName: chosen.stationName || null,
      waiting: false,
      reason: `Base of the corp's miners and combat pilots that its ${hullNameOf(entry)} (${classNameOf(entry)}, floor ${showTenths(floorTenths)}) survives: ${chosen.systemName || chosen.stationName} (${showTenths(tenths(chosen.security))})${shared}.`,
    };
  }

  // The logistics duty picks get their base at the center whose minimum chose
  // them, sixty seconds before the career placement writes its own reasons.
  for (const [characterID, duty] of logisticsDuty) {
    const center = duty.center;
    const name = `${center.systemName || center.stationName} (${showTenths(tenths(center.security))})`;
    assignments[characterID] = {
      stationID: toId(center.stationID),
      solarSystemID: toId(center.solarSystemID),
      stationName: center.stationName || null,
      waiting: false,
      logisticsRole: duty.track.role,
      reason: `At least ${duty.wanted} ${plural(duty.wanted, duty.track.noun)} stay${duty.wanted === 1 ? "s" : ""} here: ${name}.`,
    };
  }

  // A hull of no known class keeps the HQ.
  for (const { member } of noClass) {
    if (!hqStation) continue;
    assignments[toId(member.characterID)] = {
      stationID: hqStation,
      solarSystemID: hq ? toId(hq.solarSystemID) : 0,
      stationName: hq ? hq.stationName : null,
      waiting: false,
      reason: "Its hull has no class, kept at the HQ.",
    };
  }

  // Held miners docked for lost guards: still docked while the base is short,
  // else free again at the same base.
  for (const { member } of held) {
    const characterID = toId(member.characterID);
    const kept = previous[characterID];
    if (!kept || kept.coverLost !== true) continue;
    const center = centerAt(kept.stationID);
    const info = shortInfo(center);
    const cover = !info && center && usable(center) ? coverOf(center) : null;
    if (info) {
      dockedAt(center);
      assignments[characterID] = { ...kept, reason: dockedReason(center, info) };
    } else if (cover) {
      const { coverLost, ...rest } = kept;
      assignments[characterID] = {
        ...rest,
        waiting: false,
        ...(cover.by === "staging" ? { coverBy: "staging" } : {}),
        reason: cover.by === "staging"
          ? `${nameOf(center)} is covered by ${nameOf(cover.staging)}'s combat staging.`
          : `Guards of ${nameOf(center)} are full again.`,
      };
    }
    // Otherwise the base lost its cover another way (guards set to 0, center
    // lost or decommissioned): it stays docked rather than being freed there.
  }

  // (c) Why a center with a role can have no pilot of it (Q8): a per-center
  // per-role note for the card, and one CEO notice per empty qualified center.
  // Qualified means some pilot of the corp survives there; a center nobody's
  // hull reaches is explained too but is not a notice (the CEO cannot fill it).
  const notes = {};
  const emptyTexts = new Map();
  const careerOfID = new Map();
  for (const member of members) careerOfID.set(toId(member.characterID), member.careerRole);
  const savedCounts = new Map();
  for (const [id, assignment] of Object.entries(assignments)) {
    if (assignment.waiting === true || assignment.logisticsRole) continue;
    const careerRole = careerOfID.get(Number(id));
    if (careerRole !== "miner" && careerRole !== "combat") continue;
    const stationID = toId(assignment.stationID);
    savedCounts.set(`${careerRole}:${stationID}`, (savedCounts.get(`${careerRole}:${stationID}`) || 0) + 1);
  }
  const savedCountOf = (careerRole, stationID) => savedCounts.get(`${careerRole}:${stationID}`) || 0;
  const classedBy = { miner: [], combat: [] };
  for (const member of members) {
    if (!member || (member.state !== undefined && member.state !== "active")) continue;
    if (logisticsDuty.has(toId(member.characterID))) continue;
    const career = KINDS[member.careerRole];
    if (!career || career.secondary) continue;
    const cls = classOf(member);
    if (!cls) continue;
    const floor = floors && floors[career.floorKind] ? floors[career.floorKind][cls.hullClass] : undefined;
    if (!Number.isFinite(floor)) continue;
    const floorTenths = Math.round(floor * 10);
    const lowered = career.kind === "mining" ? coverFloorTenths(floors.mining, cls.hullClass) : null;
    const coverTenths = lowered === null || lowered === undefined ? null : Math.min(lowered, floorTenths);
    classedBy[member.careerRole].push({ member, career, cls, floorTenths, coverTenths: career.kind === "mining" ? coverTenths : null });
  }
  for (const center of centers) {
    if (!usable(center) || !center.roles) continue;
    const stationID = toId(center.stationID);
    for (const careerRole of ["miner", "combat"]) {
      const career = KINDS[careerRole];
      if (!center.roles.includes(career.role)) continue;
      const minimum = minimumAt(career, stationID);
      const count = savedCountOf(careerRole, stationID);
      const note = {};
      // Q3: a minimum that cannot be met says so ("wants N, has M").
      if (minimum > count) note.short = `Wants ${minimum} ${plural(minimum, career.noun)}, has ${count}.`;
      if (count === 0) {
        const classed = classedBy[careerRole];
        if (classed.length) {
          const qualified = classed.filter((entry) => candidatesFor(career, entry.floorTenths, entry.coverTenths).qualified
            .some((candidate) => toId(candidate.stationID) === stationID));
          if (!qualified.length) {
            const securityTenths = tenths(center.security);
            const passing = classed.filter((entry) => entry.floorTenths <= securityTenths);
            if (passing.length) {
              const best = [...passing].sort((a, b) => a.floorTenths - b.floorTenths || byCharacter(a, b))[0];
              note.empty = `No system at ${showTenths(best.floorTenths)}+ in its ${center.radius}-jump radius.`;
            } else {
              const best = [...classed].sort((a, b) => a.floorTenths - b.floorTenths || byCharacter(a, b))[0];
              note.empty = `No ${classNameOf(best)} may work at ${showTenths(tenths(center.security))} (floor ${showTenths(best.floorTenths)}).`;
            }
          } else if (mode === "even") {
            const bases = centers.filter((row) => usable(row) && row.roles && row.roles.includes(career.role)).length;
            note.empty = classed.length < bases ? "Even split: fewer pilots than bases."
              : `Even split: ${classed.length} ${plural(classed.length, career.noun)} over ${bases} bases with the role.`;
          } else {
            const reachable = [];
            for (const entry of classed) reachable.push(...candidatesFor(career, entry.floorTenths, entry.coverTenths).qualified);
            const bestTenths = Math.min(...reachable.map((candidate) => tenths(candidate.security)));
            if (tenths(center.security) > bestTenths + 1) {
              const pick = reachable.filter((candidate) => tenths(candidate.security) === bestTenths)
                .sort((a, b) => toId(a.stationID) - toId(b.stationID))[0];
              note.empty = `Auto: ${pick.systemName || pick.stationName} (${showTenths(bestTenths)}) is the lowest-security ${career.base} base; it takes them.`;
            } else if (careerRole === "combat" && classed.every((entry) => (assignments[toId(entry.member.characterID)] || {}).guardOf)) {
              note.empty = "Its combat pilots guard the mining bases.";
            } else {
              note.empty = "Auto: fewer pilots than bases.";
            }
          }
          if (qualified.length && note.empty) {
            const name = center.stationName || center.systemName || String(stationID);
            const entry = emptyTexts.get(stationID) || { name, texts: [] };
            entry.texts.push(note.empty);
            emptyTexts.set(stationID, entry);
          }
        }
      }
      if (Object.keys(note).length) {
        const key = center.key || String(stationID);
        if (!notes[key]) notes[key] = {};
        notes[key][careerRole] = note;
      }
    }
  }

  const hqName = hq ? (hq.stationName || hq.systemName || "the HQ") : "the HQ";
  const blockers = [];
  for (const [key, count] of [...blockerGroups.entries()].sort()) {
    const [careerRole, hullClass] = key.split(":");
    const career = KINDS[careerRole];
    const names = CLASS_NAMES[hullClass] || [hullClass, hullClass];
    blockers.push({
      code: BLOCKER_CODE,
      typeID: blockerTypeID(careerRole, hullClass),
      name: `${count} ${plural(count, career.noun)} in ${count === 1 ? `${/^[aeiou]/i.test(names[0]) ? "an" : "a"} ${names[0]}` : names[1]}`,
      reason: career.role && !centers.some((center) => usable(center) && center.roles && center.roles.includes(career.role))
        ? `${count === 1 ? "has" : "have"} no base: no center is ${career.role === "mining" ? "a mining base" : "combat staging"}. Turn that role on for a center.`
        : `${count === 1 ? "has" : "have"} no safe base. Open an office in highsec near ${hqName}.`,
      goals: [],
    });
  }
  // Guards lost: one notice per base with docked miners (mailed once per
  // episode: the key is the station, and the notice is gone when guards refill
  // or the miners move).
  for (const [stationID, count] of [...docked.entries()].sort((a, b) => a[0] - b[0])) {
    const info = guardInfo.get(stationID);
    if (!info) continue;
    blockers.push({
      code: COVER_LOST_CODE,
      typeID: stationID,
      name: `${count} ${plural(count, ["miner", "miners"])} docked at ${nameOf(info.center)}`,
      reason: `${info.present} of ${info.wanted} guards. Replace the lost guards or move the miners.`,
      goals: [],
    });
  }
  // Q8: a qualified center that stays empty is a CEO notice (once per center
  // per empty spell: the mail-once key is this code plus the station).
  for (const [stationID, entry] of [...emptyTexts.entries()].sort((a, b) => a[0] - b[0])) {
    blockers.push({ code: EMPTY_QUALIFIED_CODE, typeID: stationID, name: entry.name, reason: entry.texts.join(" "), goals: [] });
  }
  const guards = {};
  for (const [stationID, info] of guardInfo) guards[stationID] = { wanted: info.wanted, present: info.present };
  return { assignments, blockers, skipped, guards, notes };
}

module.exports = { placePilots, blockerTypeID, coverFloorTenths, BLOCKER_CODE, COVER_LOST_CODE, EMPTY_QUALIFIED_CODE, WAITING_SEARCH_JUMPS };
