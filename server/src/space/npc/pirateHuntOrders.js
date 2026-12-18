"use strict";

const { rebaseReport } = require("./ambientTraffic/livingHuntClock");

// Only designated scouts search. Unassigned hulls wait for their flight owner.
const orders = new Map();
let state = null;
let onReport = null;
let enabled = true;
function reset(next, receive) {
  if (state !== next) { orders.clear(); state = next; }
  onReport = receive;
}
function set(flight, order) {
  if (order) orders.set(flight.flightID, { flight, order });
  else orders.delete(flight.flightID);
}
// Read the live flight by key; role changes need no admission cache to expire.
function isScout(entity) {
  return Boolean(entity?.livingUniversePirate &&
    state?.flights?.[entity.livingUniverseFlightID]?.pirateRole === "scout");
}
function get(entity, now) {
  if (!entity?.livingUniversePirate) return null;
  if (state?.flights?.[entity.livingUniverseFlightID]?.encounterID) return null;
  const entry = orders.get(entity.livingUniverseFlightID);
  if (!entry) return enabled ? {
    mode: state?.flights?.[entity.livingUniverseFlightID]?.pirateRole === "scout" &&
      state.flights[entity.livingUniverseFlightID].missionJourney?.stage === "holding" ? "stalking" : "staging",
  } : null;
  const { flight, order } = entry;
  if (!flight.missionJourney && !flight.huntLeaderID && order.mode === "returning") {
    orders.delete(flight.flightID);
    return enabled ? { mode: "staging" } : null;
  }
  if (order.untilMs && order.untilMs <= now) return { ...order, mode: "returning" };
  if (order.mode !== "returning" && order.mode !== "regrouping" &&
      flight.missionJourney && flight.missionJourney.stage !== "holding") return { ...order, mode: "staging" };
  const identity = entity.livingUniverseActorID || entity.itemID;
  if (order.mode === "stalking" && order.scoutIDs && !order.scoutIDs.includes(identity)) {
    return { ...order, mode: "staging" };
  }
  if (order.mode === "committed" && order.tackleIDs) {
    const role = order.tackleIDs.includes(identity) ? "tackle" : "response";
    if (role === "response" && !order.attackReleased) return { ...order, mode: "staging", role };
    return { ...order, role };
  }
  return order;
}
const path = require("path");
const { retaliating, allowsHuntOrder } = require(path.join(__dirname, "./npcCombatTargetAdmission"));
function allows(entity, target, now, controller = null) {
  return allowsHuntOrder(entity, target, get(entity, now), now, controller, isScout(entity));
}

function receiveFromScene(report, now) {
  if (!onReport) return;
  const luNowMs = require("./ambientTraffic/livingSimClock").simNow();
  onReport(rebaseReport(report, now, luNowMs), luNowMs);
}

// A real order of a running hunt: the flight has an order from the hunt coordinator and the hunt is not returning. The
// default answer get() gives every pirate while hunts are on (staging, or stalking for a holding scout) is not an order.
function live(entity, now) {
  if (!entity?.livingUniversePirate || !orders.has(entity.livingUniverseFlightID)) return null;
  const order = get(entity, now);
  return order && order.mode !== "returning" ? order : null;
}

module.exports = { reset, set, get, live, allows, isScout, retaliating, enable: value => { enabled = value; },
  receive: (report, now) => onReport?.(report, now), receiveFromScene };
