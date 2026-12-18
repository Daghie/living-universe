"use strict";

// What a route is actually shaped like, rather than what an average says.
//
// `getEstimatedTravelMinutes` used to price every jump as one warp of
// `livingUniverseTypicalInSystemWarpAU` -- 20 AU, an average. Real gate-to-gate
// distances in this universe run from under 1 AU to well over 100, so a route
// through tight systems was over-priced and one through sprawling systems
// under-priced, in both cases by however far that system sits from the mean. The
// route planner divides gross margin by that number, so the error moves which
// runs the economy chooses.
//
// The path is already known: `buildRouteSpec` resolves a station pair into a
// system list before anything is priced. What was missing is the in-system
// distance between the two gates a route enters and leaves by, and that is all
// this module computes.
//
// One warp per jump, exactly as the average model had it. Warp `i` is inside
// system `i`, from where the ship entered -- the source station on the first leg,
// the gate it arrived through on every later one -- to the gate leading to system
// `i + 1`. The final approach from the arrival gate to the destination station is
// deliberately not counted, because adding a warp the old model did not have
// would mix a model change into a geometry change.
//
// Cost is a per-system gate index built on a cache miss and a per-route leg list cached on
// the route spec. The ranking prices the same routes over and over, so a
// geometry walk per call would show up; a walk per station pair does not.

const path = require("path");
const { createRouteGeometry, MINIMUM_LEG_AU } =
  require("../../../_secondary/routeGeometry/routeGeometry");
const worldData = require(path.join(__dirname, "../../worldData"));
const { ONE_AU_IN_METERS } = require(path.join(__dirname, "../npcWarpOrigins"));

// worldData's static gate tables live for this process. Mutable injected sources
// use the factory's invalidation API; replacing route specs is their owner's job.
const geometry = createRouteGeometry({ worldData, oneAUInMeters: ONE_AU_IN_METERS });

module.exports = { MINIMUM_LEG_AU, ...geometry };
