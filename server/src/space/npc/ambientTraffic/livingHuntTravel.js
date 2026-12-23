"use strict";

// Pursuit owns a mission cursor, never the patrol's corridor cursor. Only a
// witnessed exit supplies a destination in another system.
function createHuntTravel(d) {
  function stop(flight, now, reason) {
    d.clear(flight, now);
    flight.lastTransitionReason = reason;
    const j = flight.missionJourney;
    if (j?.kind === "pirate_pursuit") {
      d.journeys.returnHome(flight.flightID, j.ownerID, now);
    }
    d.mark(flight, { actors: false });
    d.onEnd?.(flight, now, reason);          // combat-w4: a camp chase says why it went back to camp
  }
  function tick(flight, now) {
    const j = flight.missionJourney;
    if (j?.kind !== "pirate_pursuit") return false;
    const report = flight.huntReport;
    const target = report?.source === "gate" ? report.location?.exitSystemID : report?.systemID;
    if (j.status === "returning" || j.pending?.returning) return true;
    if (!report || (d.canTarget && !d.canTarget(flight, report)) || report.expiresAtMs <= now || now >= flight.huntTravel.untilMs ||
        !d.safe(flight.currentSystemID) || !d.safe(target) ||
        (d.permits && (!d.permits(flight, target) || !d.permits(flight, flight.currentSystemID)))) {
      stop(flight, now, "hunt-contact-or-expedition-ended");
      return true;
    }
    if (report.source === "gate" && report.systemID === flight.currentSystemID &&
        target !== flight.currentSystemID && report.observedAtMs > flight.huntTravel.observedAtMs) {
      follow(flight, report, now);
    }
    // A holding mission needs fresh reports checked sooner than its ordinary
    // minute-long idle deadline. Persisted clocks still own the actual journey.
    flight.nextTransitionAtMs = Math.min(flight.nextTransitionAtMs, now + 2000);
    return true;
  }
  // C32: a pursuit and its way back are judged on the road this flight's journey will fly: a pirate pilot's on the
  // legal low/null road, any other pilot's on the plain one.
  const road = (flight, from, to) => d.journeys.piratePathTo ? d.journeys.piratePathTo(from, to, flight) : d.journeys.pathTo(from, to);
  function follow(flight, report, now) {
    const target = report?.location?.exitSystemID;
    if (report?.source !== "gate" || (d.canTarget && !d.canTarget(flight, report)) || report.expiresAtMs <= now ||
        report.systemID !== flight.currentSystemID || !d.safe(target) ||
        (d.permits && (!d.permits(flight, target) || !d.permits(flight, flight.currentSystemID)))) return false;
    const path = road(flight, flight.currentSystemID, target);
    const ingress = d.gate(target, flight.currentSystemID);
    const exit = d.gate(flight.currentSystemID, target);
    if (!path || path.length !== 2 || !path.every(d.safe) || !ingress ||
        Number(exit?.itemID) !== Number(report.location.gateID)) return false;
    const j = flight.missionJourney;
    const travel = flight.huntTravel;
    if (j && !["pirate_pursuit", "pirate_hunt"].includes(j.kind)) return false;
    if (j && travel?.observedAtMs >= report.observedAtMs) return true;
    const ordered = j?.pending?.destination || j?.destination;
    // Rebasing scene evidence as LU advances can change its LU timestamp. The
    // already ordered gate leg still spends the expedition budget only once.
    if (j && travel?.jumps > 0 && !j.pending?.returning &&
        Number(ordered?.systemID) === Number(target) &&
        Number(ordered?.anchorID) === Number(ingress.itemID)) return true;
    // 6 jumps for a stalking hunt; a gate camp's chase has its own, shorter limit (combat-w4, d.jumpLimit).
    if (j && (travel.jumps >= (d.jumpLimit ? d.jumpLimit(flight) : 6) || now >= travel.untilMs)) {
      stop(flight, now, "hunt-distance-or-time-exhausted");
      return false;
    }
    const home = j?.home.systemID || flight.currentSystemID;
    const back = road(flight, target, home);
    if (!back || back.length > 7 || !back.every(d.safe)) return false;
    const destination = { systemID: target, anchorID: ingress.itemID };
    const result = j
      ? d.journeys.divert(flight.flightID, j.ownerID, destination, now)
      : d.journeys.assign(flight.flightID, { ownerID: `hunt:${flight.flightID}:${now}`,
        kind: "pirate_pursuit", destination }, now);
    if (!result.success) {
      flight.lastTransitionReason = `hunt-declined:${result.errorMsg}`;
      return false;
    }
    flight.huntTravel = { untilMs: j ? travel.untilMs : now + 300000,
      jumps: j ? travel.jumps + 1 : 1, observedAtMs: report.observedAtMs };
    flight.lastTransitionReason = "hunting-witnessed-off-route-gate";
    d.mark(flight, { actors: false });
    return true;
  }
  return { follow, tick, stop };
}

module.exports = { createHuntTravel };
