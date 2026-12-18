"use strict";

// LANE A2 (item 87 P1) - the corp miner's real flight.
//
// The window intent is chosen and saved at the window's START by the
// simulation (playerCorpSimulation: row.flight.intent, key pcs:<char>:<serial>)
// from the same planners the settle used before. This module turns a mining
// intent into a flight: the member's mover undocks at its home station and
// flies the legal gate route to the belt (or the ore anomaly's anchor) on the
// corp route book. When the system is observed the travel engine materializes
// the member's own hull at the belt (corpHulls.adopt, C2 identity); the b33
// crew hand-off hook lets the op-squad engine adopt that SAME entity, so what
// a player sees is the member mining real rocks (owner Q8's watched half).
// UNWATCHED windows book through the off-grid cycle service under the same
// window key (playerCorpIdleMining.commit, BC5): this module only flies.
//
// The settle never re-plans: it reads the saved intent. A flight that failed
// to start (no route, mover in an op, a lost hull) leaves the window virtual
// and says so in its note; the ore is still the off-grid service's, never dice.
//
// FROZEN SHAPE (simulation + wiring use this):
//   createCorpMinerFlights({ flights, routes, crew?, log, now })
//     beginWindow({ member, row, intent, at? })
//       -> { success, data: { flightID, routeID, etaMs, systemID, anchorID } }
//        | { success: false, errorMsg }
//     endWindow(characterID, at?)       // window closed: fly home
//     registerRole()                    // flights.registerRole("miner", ...)
//     killedFor(characterID, serial)    // C3: the kill booked on that window
//     clearKill(characterID, serial)    // C3: only when the serial matches

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createCorpMinerFlights(deps = {}) {
  const flights = deps.flights;
  // R4: clears a claim of a closed op (composition); absent = nothing is judged stale.
  const releaseStaleClaim = typeof deps.releaseStaleClaim === "function" ? deps.releaseStaleClaim : () => false;
  if (!flights || typeof flights.get !== "function" || typeof flights.assign !== "function") {
    throw new TypeError("createCorpMinerFlights requires flights (createCorpFlights)");
  }
  const routes = deps.routes || null;
  const crew = deps.crew || null;
  const log = deps.log || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const flightOf = typeof deps.flightOf === "function" ? deps.flightOf : (id) => flights.get(id);

  function memberEntry(mover, characterID) {
    const members = mover && Array.isArray(mover.members) ? mover.members : [];
    return members.find((entry) => Number(entry && entry.characterID) === Number(characterID)) || null;
  }

  function killedFor(characterID, serial) {
    const mover = flightOf(toPositiveInt(characterID, 0));
    const entry = memberEntry(mover, characterID);
    const killed = entry && entry.killed;
    if (!killed) return null;
    return Number(killed.serial) === Number(serial) ? killed : null;
  }

  // C3: a kill on window N+1 survives window N's settle. Only the window the
  // kill names clears it, and the writer re-reads the row (setMember ->
  // saveFlight), so a concurrent settle cannot drop it.
  function clearKill(characterID, serial) {
    const mover = flightOf(toPositiveInt(characterID, 0));
    const entry = memberEntry(mover, characterID);
    const killed = entry && entry.killed;
    if (!killed || Number(killed.serial) !== Number(serial)) return { success: false, errorMsg: "CORP_KILL_SERIAL_MISMATCH" };
    return flights.setMember(mover.leadCharacterID || toPositiveInt(characterID, 0), toPositiveInt(characterID, 0), { killed: null });
  }

  // The frozen intent -> the anchor the flight flies to.
  function siteOf(intent) {
    const planned = intent && (intent.planned || intent);
    if (!planned || planned.activity !== "mining") return null;
    const systemID = toPositiveInt(planned.systemID, 0);
    const anchorID = toPositiveInt(planned.siteID, 0) || toPositiveInt(planned.beltID, 0);
    if (!systemID || !anchorID) return null;
    return { systemID, anchorID, beltID: toPositiveInt(planned.beltID, 0), siteID: toPositiveInt(planned.siteID, 0) };
  }

  function beginWindow(request = {}) {
    const member = request.member || null;
    const characterID = toPositiveInt(member && member.characterID, 0);
    if (!characterID) return { success: false, errorMsg: "CORP_MINER_NO_MEMBER" };
    const site = siteOf(request.intent);
    if (!site) return { success: false, errorMsg: "NO_MINING_INTENT" };
    const mover = flightOf(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    // Rally batch 2a (G11): a flight an op has claimed is the op's; a new window never starts on it (the window
    // books virtual, as for any refused start).
    if (mover.opID) return { success: false, errorMsg: "CORP_FLIGHT_HELD_BY_OP" };
    const at = Number.isFinite(Number(request.at)) ? Number(request.at) : now();
    // Interface v2: the previous window's flight home ARRIVED and the mover is
    // holding at its berth - berth it (dockAt retires the arrived journey)
    // before the new window assigns, or the miner could never fly a second
    // window. A journey still flying is never dropped: the window books
    // virtual and the mover finishes its leg.
    const journeyStatus = mover.missionJourney ? String(mover.missionJourney.status || "") : "";
    if (journeyStatus && !["arrived", "returned"].includes(journeyStatus)) {
      return { success: false, errorMsg: "CORP_FLIGHT_IN_TRANSIT" };
    }
    if (journeyStatus && typeof flights.dockAt === "function") {
      const homeStationID = toPositiveInt(mover.homeStationID, 0) || toPositiveInt(member.homeStationID, 0);
      const berthed = flights.dockAt(characterID, homeStationID, at);
      if (berthed && berthed.success === false) return berthed;
    }
    if (mover.phase && String(mover.phase) !== "docked") return { success: false, errorMsg: "CORP_FLIGHT_NOT_DOCKED" };
    let route = null;
    if (routes) {
      route = routes.routeFor({
        characterID,
        homeSystemID: toPositiveInt(mover.homeSystemID, 0) || toPositiveInt(member.homeSystemID, 0),
        homeStationID: toPositiveInt(mover.homeStationID, 0) || toPositiveInt(member.homeStationID, 0),
        dutySystemID: site.systemID,
        at,
      });
      if (!route) return { success: false, errorMsg: "CORP_ROUTE_UNAVAILABLE" };
      // v3 persists mover.corpRoute on the row; the route is set here before the
      // assign so a restart's first journey tick resolves its anchors.
      mover.corpRoute = route;
      mover.routeID = route.routeID;
    }
    const ownerID = `corp_work:${characterID}`;
    const assigned = flights.assign(characterID, {
      ownerID,
      kind: "corp_work",
      destination: { systemID: site.systemID, anchorID: site.anchorID },
    }, at);
    if (!assigned || assigned.success === false) {
      return assigned && assigned.success === false
        ? assigned
        : { success: false, errorMsg: "CORP_FLIGHT_ASSIGN_FAILED" };
    }
    // Interface v2 exposes the journey clock as flights.timing(characterID);
    // v1 bases and tests are read through _testing.travel.
    let time = null;
    if (typeof flights.timing === "function") {
      try { time = flights.timing(characterID); } catch (_error) { time = null; }
    }
    if (!time) {
      const travel = flights._testing && typeof flights._testing.travel === "function" ? flights._testing.travel() : null;
      time = travel && travel.journeys && typeof travel.journeys.timing === "function" ? travel.journeys.timing(mover) : null;
    }
    return {
      success: true,
      data: {
        flightID: mover.flightID,
        routeID: route ? route.routeID : (mover.routeID || null),
        etaMs: time && Number.isFinite(Number(time.etaMs)) ? Number(time.etaMs) : null,
        systemID: site.systemID,
        anchorID: site.anchorID,
      },
    };
  }

  // The window closed (or a hold cut it): the mover flies home on the same
  // legal route (journeys.returnHome goes to the journey's saved home anchor).
  function endWindow(characterID, at = now()) {
    const mover = flightOf(toPositiveInt(characterID, 0));
    if (!mover || (mover.phase && String(mover.phase) === "docked")) return { success: true, docked: true };
    // fixR11 (flight ownership sweep): an op-claimed flight belongs to the op until its release; the window's
    // end does not take it off the rally (the op's release sends it back to its saved task or home).
    if (mover.opID && !releaseStaleClaim(mover)) return { success: true, heldByOp: true };
    const result = flights.returnHome(toPositiveInt(characterID, 0), `corp_work:${toPositiveInt(characterID, 0)}`, at);
    if (result && result.success === false && log) {
      log.warn(`[PlayerCorpFlights] ${mover.flightID} could not fly home: ${result.errorMsg || "unknown"}`);
    }
    return result || { success: false, errorMsg: "CORP_FLIGHT_RETURN_FAILED" };
  }

  // The b33 crew hand-off: the op-squad engine adopts the SAME entity the
  // journey materialized (F7b: one hull owner), and gives it back when the
  // window ends. Hooks are optional; without a crew the hull is still drawn.
  function registerRole() {
    flights.registerRole("miner", {
      onArrived(mover, at) {
        if (!crew) return;
        try {
          const adopted = typeof crew.handoff === "function" ? crew.handoff(mover) : null;
          if (adopted && adopted.success === false && log) {
            log.warn(`[PlayerCorpFlights] ${mover.flightID} crew handoff refused: ${adopted.errorMsg || "unknown"}`);
          }
        } catch (error) {
          if (log) log.warn(`[PlayerCorpFlights] ${mover.flightID} crew handoff failed: ${error.message}`);
        }
      },
      onDepart(mover) {
        if (!crew || typeof crew.release !== "function") return;
        try {
          crew.release(mover);
        } catch (error) {
          if (log) log.warn(`[PlayerCorpFlights] ${mover.flightID} crew release failed: ${error.message}`);
        }
      },
    });
    return { success: true };
  }

  return Object.freeze({ beginWindow, clearKill, endWindow, killedFor, registerRole, siteOf });
}

module.exports = { createCorpMinerFlights };
