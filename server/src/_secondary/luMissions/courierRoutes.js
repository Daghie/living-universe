"use strict";

// where the two distance courier jobs go.
//   long haul    a station 15-25 gate jumps away on a route with no null-sec: all high-sec where one exists,
//                else through low-sec (the offer says which);
//   blockade run at agent levels 3-4, one of the null-sec regional hubs of the living economy (real NPC
//                stations, docking open to all): one of the three nearest within 45 jumps. At level 5, always
//                the nearest headquarters of a Living Universe pirate corporation.
// A breadth-first walk of the gate map per offer of these two jobs; nothing is cached or ticked.

const LONG_MIN_JUMPS = 15;
const LONG_MAX_JUMPS = 25;
const NULL_MAX_JUMPS = 45;
const NULL_CHOICES = 3;
const HQ_MAX_JUMPS = 150; // farther than any headquarters is

// Ports: neighboursOf(systemID) -> [systemID]  bandOf(systemID) -> "highsec" | "lowsec" | "nullsec" | ...
//        stationsIn(systemID) -> [stationID]   nullHubs(), pirateHeadquarters() -> [{ stationID, systemID }]
function createCourierRoutes({ neighboursOf, bandOf, stationsIn, nullHubs, pirateHeadquarters = () => [] }) {
  // Jumps from the origin to every system reachable through `allowed` systems, up to maxJumps.
  function walk(originSystemID, maxJumps, allowed) {
    const jumps = new Map([[originSystemID, 0]]);
    let frontier = [originSystemID];
    for (let depth = 1; depth <= maxJumps && frontier.length; depth += 1) {
      const next = [];
      for (const systemID of frontier) {
        for (const neighbour of neighboursOf(systemID)) {
          if (jumps.has(neighbour) || !allowed(neighbour)) continue;
          jumps.set(neighbour, depth);
          next.push(neighbour);
        }
      }
      frontier = next;
    }
    return jumps;
  }

  function longHaul(originSystemID, roll) {
    for (const throughLowsec of [false, true]) {
      if (!throughLowsec && bandOf(originSystemID) !== "highsec") continue;
      const jumps = walk(originSystemID, LONG_MAX_JUMPS,
        (systemID) => bandOf(systemID) === "highsec" || (throughLowsec && bandOf(systemID) === "lowsec"));
      const far = [...jumps].filter(([systemID, count]) => count >= LONG_MIN_JUMPS && stationsIn(systemID).length);
      if (!far.length) continue;
      const [systemID, count] = far[roll % far.length];
      const stations = stationsIn(systemID);
      return { stationID: stations[roll % stations.length], jumps: count, throughLowsec };
    }
    return null;
  }

  // The `choices` nearest of these stations, one of them by the roll.
  function nearest(originSystemID, roll, stations, maxJumps, choices) {
    const jumps = walk(originSystemID, maxJumps, () => true);
    const near = stations
      .filter((hub) => jumps.get(hub.systemID) > 0)
      .sort((a, b) => jumps.get(a.systemID) - jumps.get(b.systemID) || a.stationID - b.stationID)
      .slice(0, choices);
    if (!near.length) return null;
    const hub = near[roll % near.length];
    return { stationID: hub.stationID, jumps: jumps.get(hub.systemID) };
  }

  const blockadeRun = (originSystemID, roll) => nearest(originSystemID, roll, nullHubs(), NULL_MAX_JUMPS, NULL_CHOICES);
  const headquartersRun = (originSystemID, roll) =>
    nearest(originSystemID, roll, pirateHeadquarters(), HQ_MAX_JUMPS, 1);

  return { longHaul, blockadeRun, headquartersRun };
}

// The engine ports, everything through modApi.
function createEnginePorts({ engine }) {
  let hubs = null;
  let headquarters = null;
  const bandOf = (systemID) => engine.securityBands.getSecurityBand(systemID);
  return {
    bandOf,
    neighboursOf: (systemID) => engine.worldData.getStargatesForSystem(systemID)
      .map((gate) => Number(gate.destinationSolarSystemID)).filter((id) => id > 0),
    stationsIn: (systemID) => engine.worldData.getStationsForSystem(systemID)
      .map((station) => Number(station.stationID)).filter((id) => id > 0),
    nullHubs: () => {
      hubs ||= engine.livingEconomyCatalog.REGIONAL_HUBS
        .filter((hub) => bandOf(hub.systemID) === "nullsec")
        .map((hub) => ({ stationID: Number(hub.stationID), systemID: Number(hub.systemID) }));
      return hubs;
    },
    // Headquarters do not move, so the territory read (a pass over the population) is made once. While the
    // world is still starting, or with no living universe, there are none yet and another job is offered.
    pirateHeadquarters: () => {
      if (headquarters) return headquarters;
      let audit = null;
      try {
        audit = engine.livingUniverseRuntime.inspect.getCorporateTerritories();
      } catch (_error) {
        return [];
      }
      const found = (audit?.corporations || []).filter((corporation) => corporation.pirateFactionKey)
        .flatMap((corporation) => (corporation.bases || []).filter((base) => base.kind === "headquarters"))
        .map((base) => ({ stationID: Number(base.stationID), systemID: Number(base.systemID) }))
        .filter((base) => bandOf(base.systemID) === "nullsec");
      if (found.length) headquarters = found;
      return found;
    },
  };
}

module.exports = { LONG_MIN_JUMPS, LONG_MAX_JUMPS, NULL_MAX_JUMPS, NULL_CHOICES, HQ_MAX_JUMPS, createCourierRoutes, createEnginePorts };
