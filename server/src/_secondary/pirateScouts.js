"use strict";

const isScout = flight => flight?.pirateRole === "scout";
const patrolOwner = flight => flight.missionJourney?.kind === "pirate_scout_patrol"
  ? flight.missionJourney.ownerID : null;

// One occupancy pass per hunt tick, including destinations already reserved by scouts.
// A patrol owns a normal journey. Hunt custody can take it only after arrival.
//
// Occupancy is counted twice: once per destination system, and once per region. A work
// area spanning four regions still hands every scout the same nearest system list, so
// without the regional count they converge on one corner of it and report nothing about
// the rest. The region count is the first sort key for that reason.
//
// A path may cross empire highsec -- `d.blocked` is the only refusal, and it names space
// no pirate may route through at all. Highsec hops are counted and sorted on instead, so
// a scout takes the low and null road wherever one exists.
//
// A scout can only lead a hunt where the hunt rule accepts its way home (`d.viableHome`), so a free
// system of that kind comes first of all. Occupied ones only break ties after load: each viable
// system attracts one scout, and the rest of the work area keeps its coverage.
const PATROL_REPLAN_MS = 60000;
function patrolScouts(flights, now, d) {
  const occupied = new Map();
  const regions = new Map();
  // Memoised for the pass: the comparator asks for the same handful of systems on every
  // comparison, and a work area is fixed geography.
  const regionOf = new Map();
  const region = id => {
    if (!regionOf.has(id)) regionOf.set(id, (d.region ? d.region(id) : 0) || 0);
    return regionOf.get(id);
  };
  const add = (id, amount) => {
    occupied.set(id, (occupied.get(id) || 0) + amount);
    const key = region(id);
    regions.set(key, (regions.get(key) || 0) + amount);
  };
  const load = id => occupied.get(id) || 0;
  const regionLoad = id => regions.get(region(id)) || 0;
  const destination = f => f.missionJourney?.pending?.destination?.systemID ||
    f.missionJourney?.destination?.systemID || f.currentSystemID;
  const scouts = flights.filter(isScout);
  for (const f of scouts) add(destination(f), 1);
  for (const f of scouts) {
    const owner = patrolOwner(f);
    if (f.huntLeaderID || f.encounterID || (f.missionJourney && !owner) ||
        (owner && (f.missionJourney.status !== "arrived" || f.missionJourney.pending)) ||
        now < (f.scoutPatrolAtMs || 0) || d.contact(f) || d.pinned(f, now)) continue;
    const systems = f.dynamicRouteSpec?.offensiveSystemIDs || [];
    if (!systems.length) continue;
    const previous = destination(f);
    add(previous, -1);
    const candidates = systems.filter(id => id !== f.currentSystemID && d.safe(f, id))
      .map(id => ({ id, path: d.path(f.currentSystemID, id) }))
      .filter(c => c.path && c.path.length <= 25 && !c.path.some(id => d.blocked && d.blocked(id)))
      .map(c => ({ ...c, detour: d.pathSafe ? c.path.filter(id => !d.pathSafe(id)).length : 0,
        viable: d.viableHome ? d.viableHome(f, c.id) : true }))
      .map(c => ({ ...c, free: c.viable && load(c.id) === 0 }))
      .sort((a, b) => Number(b.free) - Number(a.free) ||
        regionLoad(a.id) - regionLoad(b.id) || load(a.id) - load(b.id) ||
        Number(b.viable) - Number(a.viable) ||
        (f.scoutVisits?.[a.id] || 0) - (f.scoutVisits?.[b.id] || 0) ||
        a.detour - b.detour || a.path.length - b.path.length || a.id - b.id);
    let chosen = previous;
    // Why a scout did not start a patrol is told once (d.refused, optional): the 25-system path limit
    // left a Sansha scout with no candidate for 15 minutes and nothing said so.
    if (!candidates.length) d.refused?.(f, "no-candidate-system-within-reach");
    for (const c of candidates) {
      if (load(c.id) > 0 && systems.includes(f.currentSystemID) && !load(f.currentSystemID)) break;
      const anchor = d.anchor(c.id, f);
      if (!anchor) continue;
      const result = owner ? d.journeys.divert(f.flightID, owner, anchor, now) :
        d.claim(f, { ownerID: `pirate-scout:${f.flightID}`, kind: "pirate_scout_patrol", destination: anchor }, now);
      if (!result.success) { d.refused?.(f, result.errorMsg || "claim-refused"); break; }
      d.refused?.(f, null);
      chosen = c.id;
      // Bounded by the authored work area, never by the number of patrol laps.
      f.scoutVisits = Object.fromEntries(systems.map(id => [id, id === c.id ? now : f.scoutVisits?.[id] || 0]));
      break;
    }
    add(chosen, 1);
    // D-60 (CPL/LU Logic, 1 Nov 2026): a scout is re-planned once a minute, not every 15 s, so it stays at
    // an anchor long enough for the prey there to be seen (the scout used to leave as the intel arrived).
    f.scoutPatrolAtMs = now + PATROL_REPLAN_MS;
    d.mark(f);
  }
}

// Where a scout holds in system S. virtualHunterIntel only reports prey whose public anchor is the
// SAME anchor the scout holds, so the scout must hold where prey actually sits. Order:
//   1. the anchor where the most prey sit now (miners at a site, duty ships, journey holds),
//   2. a lowsec mining-site anchor of S (miners come there),
//   3. a stargate (arrivals and camps); `turn` indexes the gates by ascending ID (mod the number
//      of gates); it changes with each visit, so a returning scout usually holds a different gate,
//   4. a planet or station, the old first-in-scene pick.
// preyCounts is anchorID -> prey count for S. Ties go to the lowest anchor ID so the pick is
// deterministic. Pure: the caller owns the anchor list, the once-per-tick prey counts and the turn.
const anchorKey = a => Number(a?.itemID || a?.stationID) || 0;
function chooseScoutAnchor({ anchors, preyCounts, siteAnchors = [], turn = 0 }) {
  const list = [...anchors];
  const byKey = new Map(list.map(a => [anchorKey(a), a]));
  let best = null;
  for (const [anchorID, count] of preyCounts || []) {
    if (!(count > 0) || !byKey.has(Number(anchorID))) continue;
    if (!best || count > best.count || (count === best.count && Number(anchorID) < best.anchorID)) best = { anchorID: Number(anchorID), count };
  }
  if (best) return byKey.get(best.anchorID);
  const ordered = pool => pool.filter(a => anchorKey(a) > 0).sort((a, b) => anchorKey(a) - anchorKey(b));
  const sites = ordered(siteAnchors), gates = ordered(list.filter(a => a.kind === "stargate"));
  return sites[0] || (gates.length ? gates[Math.abs(Math.trunc(Number(turn)) || 0) % gates.length] : null) ||
    list.find(a => a.kind === "planet" || a.stationID) || null;
}

// Hull classes are public scan evidence. Cargo, fits and remote live positions are not inputs.
function hullStrength(type) {
  const name = String(type?.groupName || type?.name || "").toLowerCase();
  if (/titan|supercarrier|dreadnought|carrier|capital/.test(name)) return 16;
  if (/battleship|black ops|marauder/.test(name)) return 8;
  if (/battlecruiser|command ship/.test(name)) return 4;
  if (/cruiser|recon/.test(name)) return 2;
  return 1;
}

module.exports = { isScout, patrolOwner, patrolScouts, hullStrength, chooseScoutAnchor, PATROL_REPLAN_MS };
