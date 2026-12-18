"use strict";

// Operation centers (step 4a): the saved base of each miner and combat pilot
// (lib/centers/placement); from step 5 also of each explorer and salvager.
// Saved per corp in the planning table at
// /placements/<corpID> = { assignments, blockers, updatedAtMs }, and cached.
// refresh() works the placement out again; the callers (the member service,
// the CEO's center calls) move the members whose base changed.

const { placePilots, coverFloorTenths } = require("./placement");
const { shownSecurity } = require("./operationCenters");
const { isBuilder, placeBuilders } = require("./industryPlacement");
const { systemsInArea, NO_FLOOR } = require("./workArea");

const REFRESH_GAP_MS = 60_000;
// Step 10: a mineral shortfall (and its end) must hold this long before miners
// are moved for ore (and before they may move back).
const ORE_HOLD_MS = 2 * 3600 * 1000;
// Explorers and salvagers (careerRole logistics) are placed too (step 5), and
// industrialists at the industry hubs when the CEO set some (step 11a).
const PLACED_CAREERS = Object.freeze(["miner", "combat", "explorer", "logistics", "industrialist"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createBasePlacement(deps = {}) {
  const { centers, listMembers, hullClasses } = deps;
  if (!centers || typeof centers.of !== "function") throw new TypeError("createBasePlacement requires centers");
  if (typeof listMembers !== "function") throw new TypeError("createBasePlacement requires listMembers");
  if (!hullClasses || typeof hullClasses.classOf !== "function") throw new TypeError("createBasePlacement requires hullClasses");
  if (typeof deps.systemsWithin !== "function") throw new TypeError("createBasePlacement requires systemsWithin");
  if (typeof deps.securityOf !== "function") throw new TypeError("createBasePlacement requires securityOf");
  const { systemsWithin, securityOf } = deps;
  const jumps = typeof deps.jumps === "function" ? deps.jumps : () => NaN;
  const stationsInSystem = typeof deps.stationsInSystem === "function" ? deps.stationsInSystem : () => [];
  const systemNameOf = typeof deps.systemNameOf === "function" ? deps.systemNameOf : (id) => String(id);
  // (member) -> whether an op holds the member; placement leaves those alone.
  const onOp = typeof deps.onOp === "function" ? deps.onOp : () => false;
  // (member) -> whether a trip has the member in a ship it only borrows for it
  // (a PI pickup: the industrial has no hull class). It keeps its base, as a
  // member on an op, until the trip closes.
  const onTrip = typeof deps.onTrip === "function" ? deps.onTrip : () => false;
  const heldAway = (member) => onOp(member) || onTrip(member);
  // The corp home: where a member with no saved base lives (the HQ).
  const home = deps.home || null;
  const getCorporationRecord = typeof deps.getCorporationRecord === "function" ? deps.getCorporationRecord : () => null;
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // () -> whether pilots may be placed yet. The server holds placement until
  // ops are running, so a pilot on an op is never moved as if it were free.
  const ready = typeof deps.ready === "function" ? deps.ready : () => true;
  // Step 10 (ore-need placement), all optional: shortfallOf(corporationID) ->
  // { [mineralTypeID]: short } or null when unknown (the job board's minerals);
  // oreIn(systemID) -> [oreTypeID]; oreScore(oreTypeID, short) -> number;
  // typeName(typeID). Without them nobody is moved for ore.
  const shortfallOf = typeof deps.shortfallOf === "function" ? deps.shortfallOf : null;
  const oreIn = typeof deps.oreIn === "function" ? deps.oreIn : null;
  const oreScore = typeof deps.oreScore === "function" ? deps.oreScore : null;
  // A type with no known name still reads as "type <id>", never "null".
  const typeName = (typeID) => (typeof deps.typeName === "function" && deps.typeName(typeID)) || `type ${typeID}`;
  // Step 11a, both optional: industryHubs(corporationID, role) -> [{ stationID,
  // solarSystemID, stationName, isHQ }] (lib/centers/industryHubs) and
  // workByStation(corporationID) -> { [stationID]: open batches } or null when
  // the job board is not known. Without them industrialists stay at the HQ.
  const industryHubs = typeof deps.industryHubs === "function" ? deps.industryHubs : null;
  const workByStation = typeof deps.workByStation === "function" ? deps.workByStation : null;
  const cache = new Map();
  const refreshedAt = new Map();

  function activeHull(member) {
    const hangar = Array.isArray(member && member.hangar) ? member.hangar : [];
    return member && member.activeHullID ? hangar.find((hull) => hull.hullID === member.activeHullID) || null : null;
  }

  // The saved record, or an empty one. An unreadable row is not cached.
  function load(corpID) {
    if (cache.has(corpID)) return cache.get(corpID);
    let value = { assignments: {}, blockers: [], guards: {}, ore: {}, notes: {}, updatedAtMs: 0 };
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/placements/${corpID}`);
        if (result && result.success && result.data && typeof result.data === "object") {
          value = {
            assignments: result.data.assignments && typeof result.data.assignments === "object" ? result.data.assignments : {},
            blockers: Array.isArray(result.data.blockers) ? result.data.blockers : [],
            guards: result.data.guards && typeof result.data.guards === "object" ? result.data.guards : {},
            ore: result.data.ore && typeof result.data.ore === "object" ? result.data.ore : {},
            // (c) The per-center per-role empty/short lines the card draws.
            notes: result.data.notes && typeof result.data.notes === "object" ? result.data.notes : {},
            updatedAtMs: Number(result.data.updatedAtMs) || 0,
          };
        }
      } catch (error) {
        if (log) log.warn(`[placement] record unreadable corp=${corpID}: ${error.message}`);
        return value;
      }
    }
    cache.set(corpID, value);
    return value;
  }

  // Step 10: the mineral shortfall's clock. { since, goneSince, active }: since
  // is when the shortfall began (continuously), goneSince when it ended;
  // active turns on after ORE_HOLD_MS of shortfall and off after ORE_HOLD_MS
  // without one. null from shortfallOf (board unknown) changes nothing.
  function oreClock(corpID, short, saved) {
    const clock = { since: Number(saved.since) || 0, goneSince: Number(saved.goneSince) || 0, active: saved.active === true };
    if (short === null) return clock;
    const at = now();
    if (Object.keys(short).length) {
      clock.goneSince = 0;
      if (!clock.since) clock.since = at;
      if (at - clock.since >= ORE_HOLD_MS) clock.active = true;
    } else {
      clock.since = 0;
      if (!clock.goneSince) clock.goneSince = at;
      if (clock.active && at - clock.goneSince >= ORE_HOLD_MS) clock.active = false;
    }
    return clock;
  }

  // The ore types in the systems of an area, each system's ore from oreIn.
  function oresInArea(area) {
    const found = new Set();
    for (const entry of areaSystems(area)) {
      try {
        for (const typeID of oreIn(entry.systemID) || []) found.add(toPositiveInt(typeID, 0));
      } catch (_) {
        // A system whose ore cannot be read adds none.
      }
    }
    found.delete(0);
    return [...found];
  }

  // For a center and a floor: { score, ores: [name], minerals: [name] } of the
  // ore in its area that reprocesses into the minerals in short (score 0 and
  // empty lists when none does).
  function oreNeedAt(center, floorTenths, short) {
    const area = { solarSystemID: center.solarSystemID, radius: center.radius, floor: floorTenths / 10 };
    const scored = oresInArea(area).map((typeID) => ({ typeID, score: Number(oreScore(typeID, short)) || 0 }))
      .filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score || a.typeID - b.typeID);
    const ores = scored.slice(0, 3).map((entry) => typeName(entry.typeID));
    const minerals = Object.entries(short).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 3).map(([typeID]) => typeName(Number(typeID)));
    return { score: scored.length ? scored[0].score : 0, ores, minerals };
  }

  // The systems miningOreScore reads the ore of (every usable mining center's
  // area at the loosest mining floor), each once: the planner warms their ore
  // system by system before it works the plans out (wiring warmOre), so a
  // first read that seeds a system's belts never lands inside the plans.
  function oreSystemsOf(corporationID) {
    if (!oreIn) return [];
    let view;
    try {
      view = centers.of(toPositiveInt(corporationID, 0));
    } catch (_) {
      return [];
    }
    const floors = Object.values((view.floors && view.floors.mining) || {}).filter(Number.isFinite);
    const floorTenths = floors.length ? Math.round(Math.min(...floors) * 10) : Math.round(NO_FLOOR * 10);
    const out = new Set();
    for (const center of view.centers) {
      if (center.lost || center.decommissioned || center.reinforced || !center.roles || !center.roles.includes("mining")) continue;
      try {
        for (const entry of areaSystems({ solarSystemID: center.solarSystemID, radius: center.radius, floor: floorTenths / 10 })) {
          const id = toPositiveInt(entry && entry.systemID, 0);
          if (id) out.add(id);
        }
      } catch (_) {
        // A center whose area cannot be read warms nothing.
      }
    }
    return [...out];
  }

  // Best score of any usable mining center's area at the loosest mining floor
  // (what proposals ask: does any mining base hold ore the plans lack).
  function miningOreScore(corporationID, short) {
    if (!oreIn || !oreScore || !short || !Object.keys(short).length) return 0;
    let view;
    try {
      view = centers.of(toPositiveInt(corporationID, 0));
    } catch (_) {
      return 0;
    }
    const floors = Object.values((view.floors && view.floors.mining) || {}).filter(Number.isFinite);
    const floorTenths = floors.length ? Math.round(Math.min(...floors) * 10) : Math.round(NO_FLOOR * 10);
    let best = 0;
    for (const center of view.centers) {
      if (center.lost || center.decommissioned || center.reinforced || !center.roles || !center.roles.includes("mining")) continue;
      best = Math.max(best, oreNeedAt(center, floorTenths, short).score);
    }
    return best;
  }

  // The minimum builders each hub wants: the per-center minimum of the role(s)
  // the hub has (manufacturing / research). One builder set serves both kinds
  // of work at the hub, so the larger of its two role minima is the hub's.
  function builderMinimums(hubs, distribution) {
    const overrides = distribution && distribution.overrides && typeof distribution.overrides === "object" ? distribution.overrides : {};
    const minimums = {};
    for (const hub of hubs) {
      const stationID = toPositiveInt(hub.stationID, 0);
      const row = (hub.key !== undefined && hub.key !== null && overrides[hub.key])
        || (hub.isHQ && overrides.hq) || overrides[String(stationID)] || null;
      if (!row) continue;
      let wanted = 0;
      if (hub.manufacturing) wanted = Math.max(wanted, toPositiveInt(row.manufacturing, 0));
      if (hub.research) wanted = Math.max(wanted, toPositiveInt(row.research, 0));
      if (wanted > 0) minimums[stationID] = wanted;
    }
    return minimums;
  }

  // Step 11a: where industrialists live. {} while every industry hub is the
  // HQ. With no job board known yet the saved assignments stay as they are.
  function builderAssignments(corpID, members, previous, distribution) {
    if (!industryHubs) return {};
    let hubs = [];
    try {
      const byStation = new Map();
      for (const role of ["manufacturing", "research"]) {
        for (const hub of industryHubs(corpID, role) || []) {
          const row = byStation.get(hub.stationID) || { ...hub, manufacturing: false, research: false };
          row[role] = true;
          byStation.set(hub.stationID, row);
        }
      }
      hubs = [...byStation.values()].sort((a, b) => (a.isHQ === b.isHQ ? a.stationID - b.stationID : a.isHQ ? -1 : 1));
    } catch (error) {
      if (log) log.warn(`[placement] industry hubs unreadable corp=${corpID}: ${error.message}`);
      return {};
    }
    if (!hubs.some((hub) => !hub.isHQ)) return {};
    let work = null;
    try {
      work = workByStation ? workByStation(corpID) : null;
    } catch (error) {
      if (log) log.warn(`[placement] industry work unreadable corp=${corpID}: ${error.message}`);
    }
    if (!work) {
      // Only members still building keep theirs (one who left or changed career does not).
      const builders = new Set(members.filter(isBuilder).map((member) => String(toPositiveInt(member.characterID, 0))));
      const kept = {};
      for (const [id, assignment] of Object.entries(previous || {})) if (assignment && assignment.builder && builders.has(id)) kept[id] = assignment;
      return kept;
    }
    return placeBuilders({ members, hubs, work, previous: previous || {}, onOp: heldAway, minimums: builderMinimums(hubs, distribution) });
  }

  // Works the placement out and saves it. Pilots an op or a PI trip holds, and
  // pilots with no usable hull (lost ship, unknown group), keep the base they had. Returns
  // { assignments, blockers } or null when nothing could be worked out.
  function refresh(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !ready()) return null;
    let view;
    let members;
    try {
      view = centers.of(corpID);
      // A pilot at the hub fetching its ship, or away on a work trip, still lives at its base.
      members = (listMembers(corpID) || []).filter((member) => member && member.state === "active").map((member) => {
        const away = awayBase(member);
        return away ? { ...member, homeStationID: away.stationID, homeSystemID: away.solarSystemID || member.homeSystemID, movement: null } : member;
      });
    } catch (error) {
      if (log) log.warn(`[placement] corp ${corpID} not placed: ${error.message}`);
      return null;
    }
    const previous = load(corpID);
    // Step 10: the shortfall's clock, and the ore each mining base's area holds
    // for a miner's floor (read lazily, only while the need is held).
    let short = null;
    try {
      short = shortfallOf ? shortfallOf(corpID) : null;
    } catch (error) {
      if (log) log.warn(`[placement] mineral shortfall unreadable corp=${corpID}: ${error.message}`);
    }
    const ore = oreIn && oreScore ? oreClock(corpID, short, previous.ore || {}) : { since: 0, goneSince: 0, active: false };
    const needs = new Map();
    const oreNeed = ore.active && short && Object.keys(short).length
      ? (center, floorTenths) => {
        const key = `${center.stationID}:${floorTenths}`;
        if (!needs.has(key)) needs.set(key, oreNeedAt(center, floorTenths, short));
        return needs.get(key);
      }
      : {};
    const result = placePilots({
      corporationID: corpID,
      members,
      centers: view.centers,
      floors: view.floors,
      hqStationID: view.hqStationID,
      // Pilot distribution (Q1-Q8): mode and per-center minimums.
      distribution: view.distribution,
      classOf: (member) => hullClasses.classOf(member, activeHull(member)),
      hasHull: (member) => Boolean(activeHull(member)),
      systemsWithin,
      securityOf,
      jumps,
      stationsInSystem,
      systemNameOf,
      onOp: heldAway,
      oreNeed,
      oreNeedHeld: ore.active,
      // Pilots placement leaves alone keep these (and a waiting one its blocker).
      previous: previous.assignments,
    });
    const record = { assignments: { ...result.assignments, ...builderAssignments(corpID, members, previous.assignments, view.distribution) }, blockers: result.blockers, guards: result.guards || {}, ore, notes: result.notes || {}, updatedAtMs: now() };
    if (repo) {
      try {
        const written = repo.write(table, `/placements/${corpID}`, record);
        if (written && written.success === false && log) log.warn(`[placement] corp ${corpID} not saved`);
      } catch (error) {
        if (log) log.warn(`[placement] corp ${corpID} not saved: ${error.message}`);
      }
    }
    cache.set(corpID, record);
    refreshedAt.set(corpID, now());
    return record;
  }

  // refresh() unless one ran in the last gap. true when it ran.
  function refreshIfStale(corporationID, gapMs = REFRESH_GAP_MS) {
    const corpID = toPositiveInt(corporationID, 0);
    const last = refreshedAt.get(corpID);
    if (last !== undefined && now() - last < gapMs) return false;
    return refresh(corpID) !== null;
  }

  function assignmentOf(member) {
    if (!member || !PLACED_CAREERS.includes(member.careerRole)) return null;
    const corpID = toPositiveInt(member.corporationID, 0);
    return load(corpID).assignments[toPositiveInt(member.characterID, 0)] || null;
  }

  function hqBase(member) {
    const resolved = home ? home.resolve(toPositiveInt(member && member.corporationID, 0)) : null;
    return resolved ? { stationID: resolved.stationID, solarSystemID: resolved.solarSystemID } : null;
  }

  // A hauler is based wherever its last delivery left it (the haul engine
  // relocates it to the office a delivery ends at), as long as the corp still
  // has an active office there. Hauler is a career of its own or an
  // industrialist's sub-occupation.
  function isHauler(member) {
    return Boolean(member && (member.careerRole === "hauler" || (member.careerRole === "industrialist" && member.subOccupation === "hauler")));
  }

  // The base a member away from it still lives at: a pickup trip's (step 6),
  // or a work trip's (work queue phase 2, P2-1b). null when it is not away.
  function awayBase(member) {
    if (member.pickup && toPositiveInt(member.pickup.stationID, 0)) return member.pickup;
    const trip = member.workTrip;
    return trip && trip.base && toPositiveInt(trip.base.stationID, 0) ? trip.base : null;
  }

  // While it travels (relocating, or its pod flying home) that is where it is
  // headed, so a lost ship mid-trip does not turn it around.
  // A hauler fetching its ship at the hub (step 6) still lives at the base it
  // left, so it flies back there with the new ship.
  function haulerBase(member) {
    const pickup = awayBase(member);
    const moving = !pickup && Boolean(member.movement && toPositiveInt(member.movement.toStationID, 0));
    const stationID = toPositiveInt(pickup ? pickup.stationID : moving ? member.movement.toStationID : member.homeStationID, 0);
    if (!stationID) return null;
    const corpID = toPositiveInt(member.corporationID, 0);
    let office = null;
    try {
      office = typeof centers.officeAt === "function"
        ? centers.officeAt(corpID, stationID)
        : (centers.options(corpID) || []).find((entry) => entry.stationID === stationID) || null;
    } catch (_) {
      office = null;
    }
    if (!office) return null;
    const solarSystemID = toPositiveInt(pickup ? pickup.solarSystemID : moving ? member.movement.toSystemID : member.homeSystemID, 0)
      || toPositiveInt(office.solarSystemID, 0);
    return { stationID, solarSystemID, stationName: office.stationName || null };
  }

  // { stationID, solarSystemID } the member lives at; the HQ with no saved base.
  function baseOf(member) {
    if (isHauler(member)) {
      const hauled = haulerBase(member);
      return hauled ? { stationID: hauled.stationID, solarSystemID: hauled.solarSystemID } : hqBase(member);
    }
    const assignment = assignmentOf(member);
    if (assignment && toPositiveInt(assignment.stationID, 0)) {
      return { stationID: toPositiveInt(assignment.stationID, 0), solarSystemID: toPositiveInt(assignment.solarSystemID, 0) };
    }
    return hqBase(member);
  }

  // Step 5: where a member works. { stationID, solarSystemID, radius, floor,
  // kind, hullClass } or null with no base. The radius is its base center's
  // (the HQ entry for the HQ; 1 with no center row), the floor its hull
  // class's in the center floors (-1.0, no filter, for a member with no class).
  function workAreaOf(member) {
    const base = baseOf(member);
    const stationID = toPositiveInt(base && base.stationID, 0);
    const solarSystemID = toPositiveInt(base && base.solarSystemID, 0);
    if (!stationID || !solarSystemID) return null;
    const corpID = toPositiveInt(member && member.corporationID, 0);
    let view = null;
    try {
      view = centers.of(corpID);
    } catch (_) {
      view = null;
    }
    const list = view && Array.isArray(view.centers) ? view.centers : [];
    const row = list.find((center) => toPositiveInt(center.stationID, 0) === stationID)
      || (stationID === toPositiveInt(view && view.hqStationID, 0) ? list.find((center) => center.isHQ) : null);
    const radius = row && Number.isInteger(Number(row.radius)) && Number(row.radius) >= 0 ? Number(row.radius) : 1;
    let cls = null;
    try {
      cls = hullClasses.classOf(member, activeHull(member));
    } catch (_) {
      cls = null;
    }
    const table = cls && view && view.floors ? view.floors[cls.kind] : null;
    let floor = cls && table && Number.isFinite(table[cls.hullClass]) ? table[cls.hullClass] : NO_FLOOR;
    // Step 9: a miner placed only because of cover works the lowered floor.
    const assignment = assignmentOf(member);
    if (cls && cls.kind === "mining" && assignment && assignment.coverDependent === true && assignment.waiting !== true && table) {
      const lowered = coverFloorTenths(table, cls.hullClass);
      if (lowered !== null) floor = lowered / 10;
    }
    return { stationID, solarSystemID, radius, floor, kind: cls ? cls.kind : null, hullClass: cls ? cls.hullClass : null };
  }

  // The systems of a work area: [{ systemID, jumps }], base system first.
  function areaSystems(area) {
    return area ? systemsInArea(area, systemsWithin, securityOf) : [];
  }

  // Step 10, for the proposals: every placed miner and combat pilot as
  // { characterID, careerRole, floorKind, hullClass, floor, stationID,
  // solarSystemID, waiting, coverLost, oreFor }. A member with no hull class is
  // left out, and so are explorers and salvagers (they follow those bases).
  function pilotsOf(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const saved = load(corpID);
    let view;
    let members;
    try {
      view = centers.of(corpID);
      members = listMembers(corpID) || [];
    } catch (_) {
      return [];
    }
    const out = [];
    for (const member of members) {
      if (!member || member.state !== "active" || (member.careerRole !== "miner" && member.careerRole !== "combat")) continue;
      const assignment = saved.assignments[toPositiveInt(member.characterID, 0)];
      // A logistics-duty pilot hauls; it is not a ratting/mining pilot to move for ore.
      if (!assignment || assignment.guardOf || assignment.logisticsRole) continue;
      let cls = null;
      try {
        cls = hullClasses.classOf(member, activeHull(member));
      } catch (_) {
        cls = null;
      }
      if (!cls) continue;
      const floorKind = member.careerRole === "miner" ? "mining" : "combat";
      const floor = view.floors && view.floors[floorKind] ? view.floors[floorKind][cls.hullClass] : undefined;
      if (!Number.isFinite(floor)) continue;
      out.push({
        characterID: toPositiveInt(member.characterID, 0),
        careerRole: member.careerRole,
        floorKind,
        hullClass: cls.hullClass,
        floor,
        stationID: toPositiveInt(assignment.stationID, 0),
        solarSystemID: toPositiveInt(assignment.solarSystemID, 0),
        waiting: assignment.waiting === true,
        coverLost: assignment.coverLost === true,
        oreFor: assignment.oreFor === true,
      });
    }
    return out;
  }

  function reasonOf(corporationID, characterID) {
    const assignment = load(toPositiveInt(corporationID, 0)).assignments[toPositiveInt(characterID, 0)];
    return assignment ? String(assignment.reason || "") : null;
  }

  function isWaiting(member) {
    const assignment = assignmentOf(member);
    return Boolean(assignment && assignment.waiting === true);
  }

  function blockers(corporationID) {
    return load(toPositiveInt(corporationID, 0)).blockers.map((entry) => ({ ...entry, goals: [] }));
  }

  // For the member detail: { stationName, reason, waiting }.
  function detailOf(member) {
    const hauled = isHauler(member) ? haulerBase(member) : null;
    if (hauled) return { stationName: hauled.stationName, reason: null, waiting: false };
    const assignment = assignmentOf(member);
    if (assignment) {
      return { stationName: assignment.stationName || null, reason: assignment.reason || null, waiting: assignment.waiting === true };
    }
    const resolved = home ? home.resolve(toPositiveInt(member && member.corporationID, 0)) : null;
    return { stationName: resolved ? resolved.stationName : null, reason: null, waiting: false };
  }

  // Owner 7 Dec: why a center is below its minimum, per reason. Read-only: the same
  // floor + radius qualification placement uses (placement.js qualify), applied to the
  // saved bases; it assigns nothing and saves nothing. Buckets: hull (the hull's floor is
  // above the center's security), range (its radius has no system at the floor), held (on
  // an op/trip, no hull class or no floor: placement never moves it). Builders stay
  // docked: a builder center short of its manufacturing/research minimum carries
  // { have, want } instead, the count at the center and the minimum asked.
  function shortfallsFor(list, saved, members, floors, counts) {
    const active = [];
    for (const member of members) {
      if (!member || (member.state !== undefined && member.state !== "active")) continue;
      if (member.careerRole !== "miner" && member.careerRole !== "combat") continue;
      active.push(member);
    }
    const builders = members.filter((member) => member && (member.state === undefined || member.state === "active")
      && member.careerRole === "industrialist" && member.subOccupation !== "hauler");
    const buildersAt = new Map();
    for (const member of builders) {
      const assignment = saved.assignments[toPositiveInt(member.characterID, 0)];
      if (!assignment || assignment.waiting === true) continue;
      const stationID = toPositiveInt(assignment.stationID, 0);
      buildersAt.set(stationID, (buildersAt.get(stationID) || 0) + 1);
    }
    const roleOf = { miner: "mining", combat: "combat" };
    const tenthsOf = (value) => {
      const shown = shownSecurity(value);
      return Number.isNaN(shown) ? null : Math.round(shown * 10);
    };
    const systemTenths = (systemID) => {
      let raw = NaN;
      try {
        raw = Number(securityOf(systemID));
      } catch (_) {
        raw = NaN;
      }
      return Number.isNaN(raw) ? null : tenthsOf(raw);
    };
    const safeInRadius = (center, floorTenths) => {
      let systems = [{ systemID: toPositiveInt(center.solarSystemID, 0) }];
      try {
        systems = systems.concat(systemsWithin(center.solarSystemID, center.radius) || []);
      } catch (_) {
        systems = systems.slice(0, 1);
      }
      for (const entry of systems) {
        const systemID = entry && typeof entry === "object" ? entry.systemID : entry;
        const value = systemTenths(systemID);
        if (value !== null && value >= floorTenths) return true;
      }
      return false;
    };
    const infoOf = (member) => {
      let cls = null;
      try {
        cls = hullClasses.classOf(member, activeHull(member));
      } catch (_) {
        cls = null;
      }
      const floorKind = member.careerRole === "miner" ? "mining" : "combat";
      const floor = cls && floors && floors[floorKind] ? floors[floorKind][cls.hullClass] : undefined;
      return {
        held: heldAway(member) || !cls || !Number.isFinite(floor),
        floorTenths: Number.isFinite(floor) ? Math.round(floor * 10) : null,
      };
    };
    const out = {};
    for (const center of list) {
      // The same usable filter placement uses (placement.js usable + the role check):
      // a lost, decommissioned or reinforced center, or one without the role, is not
      // short: nobody can be based there, whatever its stored minimum says.
      if (!center || center.lost || center.decommissioned || center.reinforced) continue;
      const minimums = (center.distribution && center.distribution.minimums) || {};
      const stationID = toPositiveInt(center.stationID, 0);
      const securityTenths = tenthsOf(center.security);
      const buckets = { short: 0, hull: 0, range: 0, held: 0 };
      for (const careerRole of ["miner", "combat"]) {
        const role = roleOf[careerRole];
        if (!Array.isArray(center.roles) || !center.roles.includes(role)) continue;
        const minimum = toPositiveInt(minimums[role], 0);
        if (!minimum) continue;
        const count = (counts[center.key] && counts[center.key][careerRole]) || 0;
        if (count >= minimum) continue;
        buckets.short += minimum - count;
        for (const member of active) {
          if (member.careerRole !== careerRole) continue;
          const assignment = saved.assignments[toPositiveInt(member.characterID, 0)];
          if (assignment && assignment.waiting !== true && toPositiveInt(assignment.stationID, 0) === stationID) continue;
          const info = infoOf(member);
          if (info.held) {
            buckets.held += 1;
            continue;
          }
          if (securityTenths === null || info.floorTenths === null || securityTenths < info.floorTenths) {
            buckets.hull += 1;
            continue;
          }
          if (!safeInRadius(center, info.floorTenths)) buckets.range += 1;
        }
      }
      const roles = Array.isArray(center.roles) ? center.roles : [];
      let builderWanted = 0;
      for (const role of ["manufacturing", "research"]) {
        if (roles.includes(role)) builderWanted = Math.max(builderWanted, toPositiveInt(minimums[role], 0));
      }
      const builderCount = buildersAt.get(stationID) || 0;
      if (builderWanted > builderCount) {
        buckets.short += builderWanted - builderCount;
        buckets.builders = { have: builderCount, want: builderWanted };
      }
      if (buckets.short > 0) out[center.key] = buckets;
    }
    return out;
  }

  // For the Centers page: each pilot's base, and pilots per center key.
  function summary(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const saved = load(corpID);
    let view = null;
    let list = [];
    try {
      view = centers.of(corpID);
      list = view.centers;
    } catch (_) {
      list = [];
      view = null;
    }
    const byStation = new Map(list.map((center) => [center.stationID, center.key]));
    const counts = {};
    const guardsOf = new Map();
    for (const center of list) {
      const placed = saved.guards[center.stationID];
      // Placement keeps no guards for a lost or decommissioned center.
      const guarded = Array.isArray(center.roles) && center.roles.includes("mining") && !center.lost && !center.decommissioned;
      const wanted = placed ? toPositiveInt(placed.wanted, 0) : (guarded ? toPositiveInt(center.guards, 0) : 0);
      guardsOf.set(center.key, { wanted, present: placed ? toPositiveInt(placed.present, 0) : 0 });
    }
    for (const center of list) counts[center.key] = { miner: 0, combat: 0, guards: guardsOf.get(center.key) };
    const placements = {};
    let members = [];
    try {
      members = listMembers(corpID) || [];
    } catch (_) {
      members = [];
    }
    const careerOf = new Map(members.map((member) => [toPositiveInt(member.characterID, 0), member.careerRole]));
    for (const [id, assignment] of Object.entries(saved.assignments)) {
      if (!careerOf.has(Number(id))) continue;
      placements[id] = {
        stationID: assignment.stationID,
        stationName: assignment.stationName || null,
        reason: assignment.reason || "",
        waiting: assignment.waiting === true,
        ...(assignment.logisticsRole ? { logisticsRole: assignment.logisticsRole } : {}),
      };
      const key = byStation.get(assignment.stationID);
      const career = careerOf.get(Number(id));
      if (key && assignment.waiting !== true && !assignment.logisticsRole && counts[key] && (career === "miner" || career === "combat")) counts[key][career] += 1;
    }
    // (c) The card's empty/short lines per center key, from the last refresh,
    // flattened for the window (it draws what the server sends).
    const notes = {};
    for (const [key, row] of Object.entries(saved.notes || {})) {
      const lines = [];
      for (const career of ["miner", "combat"]) {
        const note = (row && row[career]) || {};
        if (note.short) lines.push(note.short);
        if (note.empty) lines.push(note.empty);
      }
      if (lines.length) notes[key] = lines;
    }
    const shortfalls = view ? shortfallsFor(list, saved, members, view.floors, counts) : {};
    return { placements, counts, notes, shortfalls };
  }

  return Object.freeze({ refresh, refreshIfStale, baseOf, assignmentOf, reasonOf, isWaiting, blockers, detailOf, summary, workAreaOf, areaSystems, pilotsOf, miningOreScore, oreSystemsOf });
}

module.exports = { createBasePlacement, REFRESH_GAP_MS, ORE_HOLD_MS };
