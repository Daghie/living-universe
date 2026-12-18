"use strict";

// Getting a fleet from one system to another.
//
// This is a seam, and it is a seam on purpose. Today a raid crossing the one
// jump between the two home systems drops its hulls, waits out a timer, and
// spawns at the far end -- which is exactly what Living Universe does with
// every unobserved travel leg in the cluster, and which costs nothing.
//
// What it does not do is show you the trip. A fleet in transit is not on
// either grid, so you cannot watch a raid stage up, take the gate and land.
// Replacing that with real gate travel means: undock from the fortizar, warp
// to the stargate, jump, warp to the belt. The NPC engine can fly and warp
// hulls, but nothing in the tree has ever taken an NPC fleet through a
// stargate, so the honest estimate for that is "unproven", not "small".
//
// Everything above the seam -- the brain, the fleet records, the alliance
// ledger -- asks only three questions: begin a trip, is it done, where is the
// fleet now. A real implementation answers the same three. Nothing else needs
// to change.

const path = require("path");

const catalog = require(path.join(__dirname, "allianceCatalog"));
const state = require(path.join(__dirname, "allianceState"));
const fleets = require(path.join(__dirname, "allianceFleets"));

const { FLEET_STATE } = state;

// Sends a fleet to another system. The hulls go away for the duration: a
// fleet in transit is between grids, so there is nothing to render and
// nothing to shoot.
function beginTransit(alliance, fleet, destinationSystemID, nowMs, options = {}) {
  const destination = Number(destinationSystemID) || 0;
  if (!destination || destination === fleet.systemID) return false;

  if (fleet.materialized) {
    fleets.dematerializeFleet(alliance, fleet);
  }

  const durationMs = Number.isFinite(Number(options.durationMs))
    ? Math.max(0, Number(options.durationMs))
    : catalog.TRANSIT_MS;

  fleet.originSystemID = fleet.systemID;
  // The fleet is recorded at its destination for the whole trip. Anything
  // asking "where is this fleet" during transit wants to know where it is
  // going -- and it stops a fleet in flight from being counted as present at
  // home, which would let a raid defend a system it has already left.
  fleet.systemID = destination;
  fleet.arrivesAtMs = nowMs + durationMs;
  fleet.nextDecisionAtMs = fleet.arrivesAtMs;
  state.setFleetState(fleet, FLEET_STATE.TRANSITING, nowMs);
  return true;
}

function isTransitComplete(fleet, nowMs) {
  return (
    fleet.state === FLEET_STATE.TRANSITING &&
    nowMs >= (Number(fleet.arrivesAtMs) || 0)
  );
}

// Drops a fleet out of transit into whatever it crossed the gap to do.
function completeTransit(fleet, nowMs, nextState = FLEET_STATE.ACTIVE) {
  if (fleet.state !== FLEET_STATE.TRANSITING) return false;
  fleet.arrivesAtMs = 0;
  fleet.originSystemID = 0;
  state.setFleetState(fleet, nextState, nowMs);
  fleet.nextDecisionAtMs = nowMs;
  return true;
}

function estimateTransitMs() {
  return catalog.TRANSIT_MS;
}

module.exports = {
  beginTransit,
  isTransitComplete,
  completeTransit,
  estimateTransitMs,
};
