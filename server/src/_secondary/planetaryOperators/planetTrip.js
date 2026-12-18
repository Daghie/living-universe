"use strict";

// Owner decision (4 Oct 2026): a planet whose pickup station IS the
// destination (a planet in the hub's own system, collected at the hub) still
// needs a short timed trip to the planet and back before its goods are
// unloaded. There is no instant local collection.
//
// A trip is an ordinary faction freight job in the status `planet_trip`,
// flown by a real cargo hauler already docked at that station. While the
// hauler is away the job holds NO custody: the goods are still on the planet,
// so a crash, a world reset or a lost job can strand nothing. When the trip
// is over (`returnAtMs`), faction logistics' reconcile hands the job to the
// ordinary pickup path in the same pass: the owner debits the planet into
// hauler custody (`haulPlanetary`), then settles delivery at the station.
// Both steps are receipted like any other pickup.
//
// The trip is timed, not drawn in space: the hauler stays docked, unavailable
// for other work, until it returns (`hubPlanetTripMs`, tunable).
const escorts = require("../shipmentEscort");
const STATUS = "planet_trip";
const engine = require("../../modApi");
const loadSizing = require("../singleTaskFreightLoad");
const sizeTrip = loadSizing.createSingleTaskFreightLoad({
  cargoCapacityM3: loadSizing.cargoCapacityM3, isPriorityHull: () => false,
  bayPlan: require("../freightBayPlan").createFreightBayPlan(() => engine.fittedShipProfile),
});
// Crew-recovery bookkeeping may mark a docked hauler's job as returning. A
// trip that has not reserved anything has nothing to return: it still ends
// at `returnAtMs` like any other trip.
const RETURNING = new Set(["return_pending", "returned_held", "return_release_pending"]);

// The trip bypasses gate-route assignment, so it must check the docked crew
// itself. Recovery and fetching pilots, or pilots without an issued hull,
// cannot do a pickup. This reads only the flight's roster, never all actors.
function hasWorkingCrew(flight, livingState) {
  if (!flight || flight.retirementOperationID || flight.capsuleerTaskHold ||
      flight.capsuleerGroupRecovery || flight.capsuleerRouteTransfer ||
      flight.capsuleerRouteTask && flight.capsuleerRouteTask.status !== "assigned") return false;
  const roster = Array.isArray(flight.actorIDs) ? flight.actorIDs : [];
  return roster.length > 0 && roster.every(id => {
    const actor = livingState.actors?.[id];
    return actor && actor.stockDrawn === true && actor.stockReservationID &&
      !actor.capsuleerRecovery && !actor.capsuleerDetached && !actor.fetch;
  });
}

// A finite, station-local assignment before pickup is a work contract even
// though it deliberately has neither a gate route nor cargo custody yet.
function isPendingTrip(job) {
  const trip = job?.planetTrip;
  return Boolean(job?.status === STATUS && job.factionLogistics === true && job.planetaryPickup === true &&
    Number(job.planetID) > 0 && Number(job.sourceStationID) > 0 &&
    Number(job.sourceStationID) === Number(job.destinationStationID) &&
    job.sourceReservationStatus === "pending" && Number.isFinite(Number(trip?.departedAtMs)) &&
    Number(trip?.tripMs) > 0 && Number.isFinite(Number(trip?.returnAtMs)) &&
    Number(trip.returnAtMs) === Number(trip.departedAtMs) + Number(trip.tripMs));
}

// Same single-hull limits as an ordinary faction shipment, without a gate route.
function tripQuantity(trip, profile) {
  return sizeTrip(trip, profile).quantity;
}

// Assign idle haulers docked at a trip's station. Returns the jobs created.
function start({ trips, livingState, state, nowMs, limit, employerOf, hasCargoHauler, getDockedStationID,
  getFlightLogisticsProfile, allocateJobID, checkpoint, markFlight, reportFailure = () => {},
  flights: roster = Object.values(livingState.flights || {}) }) {
  const metrics = state.metrics || (state.metrics = {});
  const used = new Set();
  // One operation-scoped listing for both offers. Filter before sorting so a
  // whole-world population of miners does not become a sorted freight roster.
  const flights = roster.filter(row =>
    ["hauler", "convoy"].includes(row.family) && row.phase === "docked" &&
    !row.freightJobID && (!row.shipmentEscort || escorts.awaitingPickup(row, getDockedStationID(row))) && !row.freightReposition && hasCargoHauler(row, livingState) && hasWorkingCrew(row, livingState))
    .sort((a, b) => String(a.flightID).localeCompare(String(b.flightID)));
  let created = 0;
  for (const trip of [...trips].sort((a, b) => b.score - a.score)) {
    if (created >= limit) break;
    try {
      const stationID = Number(trip.sourceStation.stationID);
      const flight = flights.find(row => !used.has(row.flightID) &&
          Number(employerOf(row.homeCorporationID)?.factionID) === Number(trip.factionID) &&
          Number(getDockedStationID(row)) === stationID && escorts.pickupOffer(row, trip));
      if (!flight) { metrics.planetTripNoHauler = Number(metrics.planetTripNoHauler || 0) + 1; continue; }
      const profile = getFlightLogisticsProfile(flight);
      const load = sizeTrip(trip, profile);
      const quantity = load.quantity;
      if (!(quantity > 0)) { metrics.planetTripNoCapacity = Number(metrics.planetTripNoCapacity || 0) + 1; continue; }
      const returnAtMs = nowMs + trip.tripMs;
      const job = { jobID: allocateJobID(), kind: "outpost_freight", factionLogistics: true, carrierRuleVersion: 1,
        planetaryPickup: true, planetID: trip.planetID, factionID: trip.factionID, corporationID: trip.corporationID,
        planetTrip: { tripMs: trip.tripMs, departedAtMs: nowMs, returnAtMs, ...(trip.hubTier ? { hubTier: trip.hubTier } : {}) },
        status: STATUS, assignedFlightID: flight.flightID, sourceStationID: stationID, destinationStationID: stationID,
        typeID: trip.good.typeID, typeName: trip.good.name, quantity, cargoVolume: quantity * (Number(trip.good.volume) || 1),
        cargoCapacityM3: load.capacityM3, capacityUtilization: load.capacityUtilization,
        cargoBays: load.cargoBays,
        logisticsClass: profile?.logisticsClass || null,
        routeID: `planet_trip_${trip.planetID}_${stationID}`, jumps: 0, estimatedTravelMinutes: trip.tripMs / 60_000,
        priorityDemandClasses: ["stock"], replacementPriorityUnits: 0, priorityDemandUnitsByClass: { stock: quantity },
        createdAtMs: nowMs, lastUpdatedAtMs: nowMs, sourceReservationStatus: "pending",
        purchaseValue: 0, estimatedValue: (Number(trip.good.priceAnchor) || 1) * quantity };
      state.jobs[job.jobID] = job;
      flight.freightJobID = job.jobID;
      // Held docked for the trip: the hauler leaves for no other work first.
      flight.nextTransitionAtMs = Math.max(Number(flight.nextTransitionAtMs) || 0, returnAtMs);
      markFlight(flight);
      checkpoint(job, nowMs);
      used.add(flight.flightID);
      created++;
      metrics.planetTripsStarted = Number(metrics.planetTripsStarted || 0) + 1;
    } catch (error) { reportFailure("factionFreightPlanning", trip, error); }
  }
  return created;
}

// Reconcile hook. Returns false while the hauler is still away (the caller
// skips the job), true when the job continues on the ordinary pickup path.
// On return the cargo is clamped to what the planet holds; nothing is ever
// taken that the lanes do not have.
function arrive(job, { pool, nowMs, checkpoint, flight }) {
  if (job.status !== STATUS && !(RETURNING.has(job.status) && job.sourceReservationStatus !== "applied")) return true;
  if (flight?.shipmentEscort) {
    // Outside home, the existing local timed pickup starts only after the wing
    // joins. Waiting cannot debit the planet or consume the trip's travel time.
    if (!job.planetTrip.escortDepartedAtMs) {
      job.planetTrip.departedAtMs = nowMs;
      job.planetTrip.returnAtMs = nowMs + job.planetTrip.tripMs;
      if (flight.securityStatus === "protection-on-station") {
        job.planetTrip.escortDepartedAtMs = nowMs;
        flight.shipmentEscort.departed = true;
      }
      checkpoint(job, nowMs);
      return false;
    }
    if (flight.securityStatus !== "protection-on-station") return false;
  }
  if (nowMs < Number(job.planetTrip?.returnAtMs)) return false;
  const holding = (pool.listPlanetaryHoldings?.() || []).find(row => Number(row.factionID) === Number(job.factionID) &&
    Number(row.planetID) === Number(job.planetID) && Number(row.typeID) === Number(job.typeID) &&
    Number(row.berthStationID) === Number(job.sourceStationID));
  const available = Number(holding?.available) || 0;
  // Nothing left (another pickup emptied it): the reservation refuses with
  // FACTION_STOCK_UNAVAILABLE and the job closes as cancelled.
  if (available > 0) {
    const requested = Number(job.quantity);
    job.quantity = Math.min(requested, available);
    if (job.cargoBays) {
      let remaining = job.quantity;
      job.cargoBays = job.cargoBays.flatMap(row => {
        const quantity = Math.min(row.quantity, remaining);
        remaining -= quantity;
        return quantity > 0 ? [{ ...row, quantity }] : [];
      });
    }
    const unitVolume = Number(job.cargoVolume) / requested;
    if (Number.isFinite(unitVolume) && unitVolume > 0) job.cargoVolume = unitVolume * job.quantity;
  }
  job.planetTrip.returnedAtMs = nowMs;
  job.arrivedAtMs = nowMs;
  job.lastUpdatedAtMs = nowMs;
  job.status = "reserving";
  checkpoint(job, nowMs);
  return true;
}

module.exports = { STATUS, start, arrive, tripQuantity, hasWorkingCrew, isPendingTrip };
