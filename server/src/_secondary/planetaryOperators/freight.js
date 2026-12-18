"use strict";

// P2: planet stock is collected by REAL haulers. Each planetary holding (one
// faction, planet and product, at the berth station in the planet's system)
// becomes an ordinary faction freight opportunity; the logistics planner picks
// a docked hauler, and `pool.haulPlanetary` debits the planet and puts the
// cargo in transit in one transaction. Nothing is credited before delivery.
//
// Destinations, in order: a station of the faction that asked for the product
// as a production input, then the faction's hub up to its P5 reserve target,
// then (owner 4 Oct 2026) the hub again up to its larger surplus cap
// (`hubSurplusCapFactor` x the reserve target). Stock the hub holds above its
// reserve is what surplus.js offers to later market traders (#255).
// Cargo already flying to a destination counts against its need, so a slow
// hauler does not invite a second one for the same shortfall.
//
// A destination that is the planet's own pickup station (a planet in the
// hub's system, collected at the hub) is never collected instantly (owner
// 4 Oct 2026): it becomes a timed planet trip (planetTrip.js), pushed to the
// caller's `trips` array instead of the route offers. Without `trips` it is
// skipped.
//
// Bounded per call: at most 64 new-work holdings visited (a rotating cursor
// in `state.planetaryPickupCursor`) and `maxPickupOffersPerPass` new offers.
// Already arrived pickups revalidate one hinted holding each, at most
// `maxActivePickups` continuations. All rows share that active-job ceiling.
const { resolveConfig } = require("./config");
const { recipeNeeds, hubTargets } = require("./reserves");
const { requestClass } = require("../freightDispatchOrder");

const ACTIVE = new Set(["planet_trip", "reserving", "in_transit", "delivery_pending", "return_pending", "returned_held", "return_release_pending"]);

function opportunities({ pool, access, catalog, routePlanner, requirements = [], state = {}, livingState = null,
  reportFailure = () => {}, config, piCatalog, hubOf, employer, isStationTransfer = () => false, limit, trips = null, pickupTargets = [] } = {}) {
  const settings = resolveConfig(config);
  const metrics = state.metrics || (state.metrics = {});
  const holdings = pool.listPlanetaryHoldings?.() || [];
  metrics.planetaryHoldings = holdings.length;
  metrics.planetaryPickupNoRoute = 0;
  metrics.planetaryPickupNoDestination = 0;
  if (!holdings.length) return [];
  const products = piCatalog || require("./catalog").defaultCatalog();
  const owners = employer || require("../../modApi").factionProductionOwners.getEmployer;
  const hub = hubOf || require("./runtime").factionHub;
  // One pass over jobs: active planetary pickups, and cargo inbound by
  // destination and product (planetary or not: any delivery fills a need).
  let active = 0;
  const inbound = new Map();
  for (const job of Object.values(state.jobs || {})) {
    if (!job?.factionLogistics || !ACTIVE.has(job.status)) continue;
    if (job.planetaryPickup) active++;
    const key = `${job.destinationStationID}:${job.typeID}`;
    inbound.set(key, (inbound.get(key) || 0) + Number(job.quantity || 0));
  }
  metrics.planetaryPickupsActive = active;
  if (active >= settings.maxActivePickups) return [];
  // Production-input requests for PI goods, by faction and product.
  const requests = new Map();
  for (const request of requirements) {
    try {
      if (request.demandKind !== "production_input" || !(request.remainingQuantity > 0) || !products.product(request.typeID)) continue;
      const owner = owners(request.corporationID);
      if (!owner || !access.authorize(owner, Number(request.stationID))) continue;
      const key = `${owner.factionID}:${Number(request.typeID)}`;
      if (!requests.has(key)) requests.set(key, []);
      // A request row states the whole line; what the station holds is netted here.
      requests.get(key).push({ corporationID: Number(request.corporationID), stationID: Number(request.stationID),
        deliveryClass: requestClass(request),
        quantity: Math.trunc(request.remainingQuantity) - pool.available(owner.factionID, Number(request.typeID), Number(request.stationID)) });
    } catch (error) { reportFailure("factionFreightPlanning", request, error); }
  }
  const needs = recipeNeeds(products, { runsCovered: settings.reserveRuns });
  const result = [];
  const capacity = settings.maxActivePickups - active;
  const cap = Math.min(limit ?? settings.maxPickupOffersPerPass, capacity);
  const start = Number(state.planetaryPickupCursor || 0) % holdings.length;
  const tripsBefore = trips ? trips.length : 0;
  const made = () => result.length + (trips ? trips.length - tripsBefore : 0);
  const key = row => `${Number(row.factionID)}:${Number(row.berthStationID || row.stationID)}:${Number(row.typeID)}`;
  const continued = new Set();
  function offerHolding(holding) {
    try {
      const sourceStation = catalog.getStation(holding.berthStationID), good = catalog.getGood(holding.typeID);
      if (!sourceStation || !good) return;
      const destinations = (requests.get(`${holding.factionID}:${holding.typeID}`) || []).slice();
      const hubRow = hub(holding.factionID, livingState);
      if (hubRow) {
        const { reserve, surplusCap } = hubTargets(needs.get(holding.typeID) || 0, settings);
        const held = pool.available(holding.factionID, holding.typeID, hubRow.stationID);
        const hub = { corporationID: hubRow.corporationID, stationID: hubRow.stationID };
        destinations.push({ ...hub, hubTier: "reserve", quantity: Math.max(0, reserve - held) },
          { ...hub, hubTier: "surplus", quantity: Math.max(0, surplusCap - held) });
      }
      let offered = false, routed = false;
      for (const destination of destinations) {
        const needed = destination.quantity - (inbound.get(`${destination.stationID}:${holding.typeID}`) || 0);
        if (!(needed > 0)) continue;
        const destinationStation = catalog.getStation(destination.stationID);
        if (destination.stationID === Number(holding.berthStationID)) {
          if (!trips || !destinationStation) continue;
          routed = true;
          const quantity = Math.min(holding.available, needed);
          trips.push({ factionLogistics: true, planetaryPickup: true, planetTrip: true, planetID: holding.planetID,
            deliveryClass: destination.deliveryClass || "reserve",
            factionID: holding.factionID, corporationID: destination.corporationID, sourceStation, destinationStation: sourceStation,
            good, jumps: 0, sourceAvailable: quantity, destinationNeeded: quantity, sourceUnitPrice: good.priceAnchor || 1,
            tripMs: settings.hubPlanetTripMs, ...(destination.hubTier ? { hubTier: destination.hubTier } : {}),
            score: destination.hubTier === "surplus" ? 0.5 : 1, stockOnly: true });
          inbound.set(`${destination.stationID}:${holding.typeID}`, (inbound.get(`${destination.stationID}:${holding.typeID}`) || 0) + quantity);
          offered = true;
          break;
        }
        const routeSpec = destinationStation && routePlanner.buildRouteSpec(sourceStation, destinationStation, holding.factionID);
        if (!routeSpec) continue;
        routed = true;
        const jumps = isStationTransfer(routeSpec) ? 0 : Math.max(0, routeSpec.systemIDs.length - 1);
        const quantity = Math.min(holding.available, needed);
        result.push({ factionLogistics: true, planetaryPickup: true, planetID: holding.planetID,
          deliveryClass: destination.deliveryClass || "reserve",
          factionID: holding.factionID, corporationID: destination.corporationID,
          sourceStation, destinationStation, good, routeSpec, jumps,
          sourceAvailable: quantity, destinationNeeded: quantity,
          sourceUnitPrice: good.priceAnchor || 1, travelMinutes: routePlanner.getEstimatedTravelMinutes(jumps),
          ...(destination.hubTier ? { hubTier: destination.hubTier } : {}),
          // Surplus fills the hub only after factories and the reserve.
          score: destination.hubTier === "surplus" ? 0.5 : 1, stockOnly: true });
        inbound.set(`${destination.stationID}:${holding.typeID}`, (inbound.get(`${destination.stationID}:${holding.typeID}`) || 0) + quantity);
        offered = true;
        break;
      }
      if (!offered && destinations.some(row => row.quantity > 0)) {
        if (routed) return;
        metrics.planetaryPickupNoRoute++;
      } else if (!offered) metrics.planetaryPickupNoDestination++;
    } catch (error) { reportFailure("factionFreightPlanning", holding, error); }
  }
  // A crew already sent for a load revalidates that single candidate before
  // the rotating new-work window. It shares the indices above and cached routes;
  // at most 24 continuations and the normal two new offers, within active capacity.
  if (pickupTargets.length) {
    const bySource = new Map(holdings.map(holding => [key(holding), holding]));
    for (const target of pickupTargets.slice(0, settings.maxActivePickups)) {
      if (made() >= capacity) break;
      const holding = bySource.get(key(target));
      if (!holding) continue;
      continued.add(key(holding));
      offerHolding(holding);
    }
  }
  const continuationOffers = made();
  metrics.planetaryPickupContinuationOffers = continuationOffers;
  for (let visited = 0; visited < Math.min(64, holdings.length) &&
      made() - continuationOffers < cap && made() < capacity; visited++) {
    const holding = holdings[(start + visited) % holdings.length];
    state.planetaryPickupCursor = (start + visited + 1) % holdings.length;
    if (!continued.has(key(holding))) offerHolding(holding);
  }
  return result;
}

module.exports = { opportunities, ACTIVE };
