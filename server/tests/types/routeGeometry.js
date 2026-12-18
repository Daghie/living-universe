// Compile-only contract checks. An unused @ts-expect-error fails the typecheck.
const { createRouteGeometry } = require("../../src/_secondary/routeGeometry/routeGeometry");
const worldData = { getStationByID: () => null, getStargatesForSystem: () => [] };
createRouteGeometry({ worldData, oneAUInMeters: 1 });
// @ts-expect-error Unit conversion must be numeric.
createRouteGeometry({ worldData, oneAUInMeters: "AU" });
// @ts-expect-error The source must provide both targeted lookup methods.
createRouteGeometry({ worldData: { getStationByID: () => null }, oneAUInMeters: 1 });
// @ts-expect-error Gate lookups must return iterable rows, not a count.
createRouteGeometry({ worldData: { ...worldData, getStargatesForSystem: () => 3 }, oneAUInMeters: 1 });
