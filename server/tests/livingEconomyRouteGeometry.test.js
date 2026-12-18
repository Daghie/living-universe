"use strict";

// A route used to be priced as one 20 AU warp per jump.
//
// Twenty AU is an average, and a poor one: measured across 400 real routes
// through this universe the mean gate-to-gate leg is 34.7 AU, the median 33.7,
// and the spread runs from gate clusters under 1 AU to 164 AU. So the flat
// number under-priced the typical route and mis-ranked the extremes in both
// directions -- and the route planner divides gross margin by that number, so
// the error moves which runs the economy chooses.
//
// The path was never the missing piece: `buildRouteSpec` resolves a station pair
// into a system list before anything is priced. These cases pin the part that
// was missing, the in-system distance between the gates a route enters and
// leaves by, and the two properties it has to keep: one warp per jump, and a
// clean fall back to the average when the geometry cannot be resolved.
//
// World lane: real stargate positions need the static universe.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const ambientPath = "server/src/space/npc/ambientTraffic";

const routeGeometry = require(path.join(repoRoot, ambientPath, "livingEconomyRouteGeometry"));
const routePlanner = require(path.join(repoRoot, ambientPath, "livingEconomyRoutePlanner"));
const catalog = require(path.join(repoRoot, ambientPath, "livingEconomyCatalog"));
const worldData = require(path.join(repoRoot, "server/src/space/worldData"));
const marketTopology = require(path.join(repoRoot, "server/src/services/market/marketTopology"));

// A hull to price with. The numbers are a plausible industrial rather than a
// doctrine, because these cases are about the route and not about the ship.
const HAULER = {
  source: "fitted",
  alignTimeSeconds: 8,
  maxVelocity: 220,
  warpSpeedAU: 4.5,
};

function sampleRoutes(limit) {
  const stations = catalog.STATIONS;
  const routes = [];
  for (let index = 0; index < stations.length && routes.length < limit; index += 1) {
    const source = stations[index];
    const destination = stations[((index * 37) + 11) % stations.length];
    if (source.stationID === destination.stationID) continue;
    const routeSpec = routePlanner.buildRouteSpec(source, destination);
    if (routeSpec) routes.push(routeSpec);
  }
  return routes;
}

test("a route resolves one warp leg per jump", { skip }, () => {
  const routes = sampleRoutes(120);
  assert.ok(routes.length >= 50, `expected real routes to sample, got ${routes.length}`);
  let withGeometry = 0;
  for (const routeSpec of routes) {
    if (!routeSpec.warpLegsAU) continue;
    withGeometry += 1;
    assert.equal(
      routeSpec.warpLegsAU.length,
      routeSpec.systemIDs.length - 1,
      `${routeSpec.routeID}: one warp per jump`,
    );
    for (const legAU of routeSpec.warpLegsAU) {
      assert.ok(
        Number.isFinite(legAU) && legAU >= routeGeometry.MINIMUM_LEG_AU,
        `${routeSpec.routeID}: leg ${legAU} should be a real distance`,
      );
    }
  }
  // The universe is fully connected by gates with positions, so a resolution
  // failure is a defect rather than a shrug. If this ever starts failing, the
  // fallback is still correct -- it is the coverage claim that would be wrong.
  assert.equal(withGeometry, routes.length, "every sampled route should resolve geometry");
});

test("the legs are the real gate positions, not an average", { skip }, () => {
  const routes = sampleRoutes(120).filter((routeSpec) => routeSpec.warpLegsAU);
  const legs = routes.flatMap((routeSpec) => [...routeSpec.warpLegsAU]);
  assert.ok(legs.length > 300, `expected a decent sample of legs, got ${legs.length}`);
  const distinct = new Set(legs.map((value) => value.toFixed(3)));
  // A flat model produces one value. Routes share intermediate systems, so
  // repeats are expected and the bar is a spread rather than uniqueness.
  assert.ok(distinct.size > 200, `only ${distinct.size} distinct legs out of ${legs.length}`);
  const mean = legs.reduce((total, value) => total + value, 0) / legs.length;
  assert.ok(mean > 20, `the real mean leg is well above the 20 AU average, got ${mean.toFixed(1)}`);
  assert.ok(legs.some((value) => value < 5), "some systems are tight");
  assert.ok(legs.some((value) => value > 60), "some systems are sprawling");
});

test("a route's first leg starts at the station, later legs at the gate flown in through", { skip }, () => {
  // Two adjacent systems with stations, so the route is exactly one jump and the
  // only leg is source station to the gate out.
  const stations = catalog.STATIONS;
  let routeSpec = null;
  let sourceStation = null;
  for (let index = 0; index < stations.length && !routeSpec; index += 1) {
    for (let other = index + 1; other < stations.length && !routeSpec; other += 1) {
      const path_ = marketTopology.getShortestPath(
        stations[index].systemID,
        stations[other].systemID,
      );
      if (!path_ || path_.length !== 2) continue;
      sourceStation = stations[index];
      routeSpec = routePlanner.buildRouteSpec(stations[index], stations[other]);
    }
  }
  assert.ok(routeSpec && routeSpec.warpLegsAU, "expected a one-jump route between catalog stations");
  assert.equal(routeSpec.warpLegsAU.length, 1);

  const station = worldData.getStationByID(sourceStation.stationID);
  const gate = worldData
    .getStargatesForSystem(routeSpec.systemIDs[0])
    .find((entry) => Number(entry.destinationSolarSystemID) === Number(routeSpec.systemIDs[1]));
  assert.ok(station && gate, "station and gate should both be in the world data");
  const expectedAU = routeGeometry._testing.distanceAU(station.position, gate.position);
  assert.ok(
    Math.abs(routeSpec.warpLegsAU[0] - Math.max(routeGeometry.MINIMUM_LEG_AU, expectedAU)) < 0.001,
    `leg ${routeSpec.warpLegsAU[0]} should be the station-to-gate distance ${expectedAU}`,
  );
});

test("geometry and the average both price, and they disagree route by route", { skip }, () => {
  const routes = sampleRoutes(120).filter((routeSpec) => routeSpec.warpLegsAU);
  let higher = 0;
  let lower = 0;
  for (const routeSpec of routes) {
    const jumps = routeSpec.systemIDs.length - 1;
    const withGeometry = routePlanner.getEstimatedTravelMinutes(jumps, HAULER, routeSpec);
    const withAverage = routePlanner.getEstimatedTravelMinutes(jumps, HAULER, null);
    assert.ok(withGeometry > 0 && withAverage > 0);
    if (withGeometry > withAverage) higher += 1;
    if (withGeometry < withAverage) lower += 1;
  }
  // The point of the change is that routes stop being priced identically. Both
  // directions have to appear, or the geometry has become a constant offset.
  assert.ok(higher > 0, "some routes should price higher than the average said");
  assert.ok(lower > 0, "some routes should price lower than the average said");
});

test("an unresolvable route falls back to the average rather than to a partial answer", { skip }, () => {
  assert.equal(routeGeometry.resolveRouteLegDistancesAU([30_000_142], 60_003_760), null);
  assert.equal(routeGeometry.resolveRouteLegDistancesAU([], 60_003_760), null);
  // A station ID that is not a station has no position to warp from.
  assert.equal(
    routeGeometry.resolveRouteLegDistancesAU([30_000_142, 30_000_144], 1),
    null,
  );

  // And a route spec carrying no legs prices as the average, not as zero warp.
  const jumps = 6;
  const withoutLegs = routePlanner.getEstimatedTravelMinutes(jumps, HAULER, {
    routeID: "test_no_legs",
    warpLegsAU: null,
  });
  assert.equal(withoutLegs, routePlanner.getEstimatedTravelMinutes(jumps, HAULER, null));
});

test("warp seconds are computed once per hull per route", { skip }, () => {
  const routeSpec = sampleRoutes(20).find((entry) => entry.warpLegsAU);
  assert.ok(routeSpec, "expected a route with geometry");
  // Same object identity for the hull, which is what `fittedShipProfile` hands
  // out -- it caches and freezes one profile per distinct fit.
  const first = routePlanner._testing.getRouteWarpSecondsForProfile(routeSpec, HAULER);
  const second = routePlanner._testing.getRouteWarpSecondsForProfile(routeSpec, HAULER);
  assert.ok(first > 0);
  assert.equal(first, second);
});
