"use strict";

// C97 on the real map: the LU runtime's own native ports (createExternalTravelPorts: real gates, real warp times), the real
// journey engine, the real gate graph and the game's own high-sec rule. Jita - Amarr is 45 jumps in high-sec and far fewer
// through low-sec. The answers for many pairs are checked against a second, plain search written here.

require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { CORP, haulRoads, haulRoutesModule } = require("./helpers/playerCorp/haulRoads");

const JITA = 30000142;
const AMARR = 30002187;
const STATIONS = { [JITA]: 60003760, [AMARR]: 60008494 };

function realWorld() {
  const modApi = require("../src/modApi");
  const topology = require("../src/services/market/marketTopology");
  const worldData = require("../src/space/worldData");
  const isHighSec = (id) => modApi.securityBands.getSecurityBand(id) === "highsec";
  const isNullSec = (id) => modApi.securityBands.getSecurityBand(id) === "nullsec";
  const gateOf = (from, to) => (worldData.getStargatesForSystem(from) || []).find((gate) => Number(gate.destinationSolarSystemID) === Number(to));
  return { topology, worldData, isHighSec, isNullSec, real: {
    topology, isHighSec, isNullSec, stationOf: (id) => STATIONS[id] || 0,
    externalPorts: (owner) => modApi.livingUniverseRuntime.createExternalTravelPorts(owner),
    gateBetween: (from, to) => ({ sourceGateID: gateOf(from, to).itemID, destinationGateID: gateOf(to, from).itemID }),
  } };
}

test("Jita - Amarr on the real engine: high-sec all the way, there and back, on time", { skip }, () => {
  const { real, topology, isHighSec } = realWorld();
  const shortest = topology.getShortestPath(JITA, AMARR);
  assert.ok(shortest.some((id) => !isHighSec(id)), "the shortest way goes through low-sec, so the row can bite");
  const world = haulRoads({ real, home: JITA });
  const { setSharedForTests } = require("../src/_secondary/livingDangerMap");
  setSharedForTests(world.danger);   // the native ports read the shared danger map
  try {
    for (const [from, to] of [[JITA, AMARR], [AMARR, JITA]]) {
      const startedAtMs = world.clock.t;
      const ordered = world.order(from, to);
      assert.equal(ordered.success, true, ordered.errorMsg);
      const visited = world.fly({ ids: true, limit: 1000 });
      assert.deepEqual(visited.filter((id) => !isHighSec(id)), [], "never in low-sec");
      assert.equal(visited[0], from);
      assert.equal(visited[visited.length - 1], to);
      assert.deepEqual(ordered.data.route, visited, "the route book's way is the way flown");
      assert.equal(world.clock.t - startedAtMs, ordered.data.etaMs, "the ETA is the time of the way flown");
    }
  } finally {
    setSharedForTests(null);
    world.stop();
  }
});

test("100 pairs all over known space: the way is a real road, with the least null-sec there is, then low-sec against jumps by the limit", { skip }, () => {
  const { topology, worldData, isHighSec, isNullSec } = realWorld();
  const routes = haulRoutesModule.createHaulRoutes({ getCorporationRecord: () => null, topology: () => topology, isHighSec, isNullSec,
    dangerMap: () => ({ redSystemIDs: () => [], isBlocked: () => false, dependencyFor: () => ({ blockedVersion: 0 }) }) });
  // The plain check: one pass over all systems by (null-sec systems entered between the ends, then ten jumps for each
  // low-sec one plus the jumps, a draw to fewer low-sec ones); highOnly = through high-sec systems alone.
  const TEN = 10;
  function best(from, to, highOnly = false) {
    const done = new Map();
    let open = [[0, 0, 0, from]];
    while (open.length) {
      open.sort((a, b) => a[0] - b[0] || (a[1] - b[1]) * TEN + a[2] - b[2] || a[1] - b[1]);
      const [nulls, low, jumps, at] = open.shift();
      if (done.has(at)) continue;
      done.set(at, [nulls, low, jumps]);
      if (at === to) return [nulls, low, jumps];
      for (const next of topology.getNeighborSystemIDs(at)) {
        if (highOnly && next !== to && !isHighSec(next)) continue;
        const nullSec = next !== to && isNullSec(next);
        if (!done.has(next)) open.push([nulls + (nullSec ? 1 : 0), low + (next !== to && !isHighSec(next) && !nullSec ? 1 : 0), jumps + 1, next]);
      }
    }
    return null;
  }
  const systems = worldData.getSolarSystems().map((system) => Number(system.solarSystemID))
    .filter((id) => id < 31000000 && topology.getNeighborSystemIDs(id).size > 0).sort((a, b) => a - b);
  assert.ok(systems.length > 5000, `${systems.length} systems`);
  const high = systems.filter(isHighSec);
  const low = systems.filter((id) => !isHighSec(id));
  let seed = 97;
  const pick = (list) => { seed = (seed * 1103515245 + 12345) % 2147483648; return list[seed % list.length]; };
  const pairs = Array.from({ length: 100 }, (_, i) => (i % 5 === 0 ? [pick(low), pick(high)] : i % 5 === 1 ? [pick(high), pick(low)] : [pick(high), pick(high)]));
  pairs.push([30000774, 30002696]);   // 36 jumps by low-sec systems alone
  pairs.push([30004247, 30003588]);   // no null-sec needed; by low-sec systems alone the way took six of them
  let highWays = 0;
  let islands = 0;
  let lowEnds = 0;
  for (const [from, to] of pairs) {
    const plain = topology.getShortestPath(from, to);
    const way = routes.way(CORP, from, to);
    if (from === to || !plain.length) { assert.deepEqual(way, from === to ? [from] : []); continue; }
    assert.equal(way[0], from);
    assert.equal(way[way.length - 1], to);
    for (let i = 1; i < way.length; i += 1) assert.ok(topology.getNeighborSystemIDs(way[i - 1]).has(way[i]), `${way[i - 1]} -> ${way[i]} is a gate`);
    const highWay = isHighSec(from) && isHighSec(to) ? best(from, to, true) : null;
    const [nullCount, lowCount, jumps] = highWay || best(from, to);
    const flownNull = way.slice(1, -1).filter(isNullSec).length;
    const flownLow = way.slice(1, -1).filter((id) => !isHighSec(id)).length - flownNull;
    if (from === 30004247) assert.equal(flownNull, 0, "no null-sec on 30004247 -> 30003588");
    assert.deepEqual([flownNull, flownLow, way.length - 1], [nullCount, lowCount, jumps], `${from} -> ${to}`);
    if (highWay) {
      assert.equal(flownNull + flownLow, 0, `${from} -> ${to}: high-sec all the way`);
      highWays += 1;
    } else {
      const inside = plain.slice(1, -1);
      const saved = inside.filter((id) => !isHighSec(id)).length - flownLow;
      if (!inside.some(isNullSec)) assert.ok(way.length - plain.length <= TEN * saved, `${from} -> ${to}: ${way.length - plain.length} jumps more for ${saved} low-sec systems`);
      if (isHighSec(from) && isHighSec(to)) islands += 1; else lowEnds += 1;
    }
  }
  assert.ok(highWays >= 20 && lowEnds >= 30 && islands >= 1, `every kind was seen (${highWays} high-sec ways, ${lowEnds} with a low-sec end, ${islands} without a high-sec way)`);
});
