"use strict";

// Item 87 fixR13b (owner 10 Dec): the ONE shared release-on-loss path.
//
// A corp member whose ship is lost (playerCorpMemberService.recordLoss, the one
// place every loss goes through: ops, couriers, center hauls, window settle,
// salvage/explore presence, /corp loss) is podded and flies home. Whatever it
// was doing for the corp with that ship must not outlive the ship, or the member
// carries a stale claim into the NEXT ship: an op claim that keeps it out of
// hauls and duty, a wing it no longer flies in, a journey/destination of the old
// window that the next window "resumes", a work trip it can no longer fly.
//
// release(member) is called by the member service's onMemberLost listener AFTER
// the loss is booked (the listener fires once per loss, never on a replay). It
//   - clears the flight's op claim            (flights.clearOp)
//   - takes the member out of its wing        (wings.breakForOp, reason
//     "member-lost": the leaver carries no copy of the wing's flight)
//   - ends the member's own flight state      (journey, intent, route, rally
//     destination: the mover is reset and docked)
//   - ends the member's work trip             (workTrips.abandon)
//
// MONEY: this module makes no booking, payment, wallet or ledger-claim call and
// is given none. Its deps are flights, wings (breakForOp only - never the
// wings' onMemberLost, which records a loss tripKey for the settle), and the
// work trips' abandon. The existing loss booking (hull cost, treasury, SRP, the
// task's own settle) runs exactly as before and exactly once.
//
// NOT here (each of these is owned by the module that books its loss; a second
// release here would race the booking it runs inside): operation attendance and
// its ledger hold (playerCorpOps applyLosses / markLost / markLostLive), a
// courier or center haul's ledger hold and cargo (couriers.settleLost /
// centerHauls.settleLost), a PI pickup trip (piPickups lost), a relocation and
// the ship order (ships.recordLoss).
//
// After the release the member takes its next task only when the existing
// replacement flow gives it a ship again: members are skipped while podded
// (simulation window pass, couriers/hauls planners read the member's hull).

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const resolve = (dep) => {
  try {
    return typeof dep === "function" ? dep() || null : dep || null;
  } catch (_error) {
    return null;
  }
};

function createLossRelease(deps = {}) {
  const log = deps.log || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const warn = (message) => { if (log && typeof log.warn === "function") log.warn(`[PlayerCorpLossRelease] ${message}`); };

  function step(done, name, characterID, fn) {
    try {
      const result = fn();
      if (result === true) done.push(name);
      else if (result && result.success === false) warn(`${name} for ${characterID} not released: ${result.errorMsg || "refused"}`);
    } catch (error) {
      warn(`${name} for ${characterID} failed: ${error.message}`);
    }
  }

  // Never throws; returns the names of what it released (rows read them).
  function release(member, hull = null, atMs = now()) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const done = [];
    if (!characterID) return done;
    const flights = resolve(deps.flights);
    const wings = resolve(deps.wings);
    const workTrips = resolve(deps.workTrips);
    const moverOf = () => (flights && typeof flights.get === "function" ? flights.get(characterID) : null);

    // 1. the op's flight claim (the op's own bookkeeping is the op's).
    step(done, "op-claim", characterID, () => {
      const mover = moverOf();
      if (!mover || !mover.opID || typeof flights.clearOp !== "function") return false;
      const cleared = flights.clearOp(characterID);
      if (cleared && cleared.success === false) return cleared;
      mover.opID = null;
      return true;
    });

    // 2. the wing: the member leaves; the rest re-form or fly solo. No loss row.
    step(done, "wing", characterID, () => {
      const mover = moverOf();
      const crew = mover && Array.isArray(mover.members) ? mover.members.filter((entry) => entry && !entry.killed) : [];
      if (!mover || crew.length < 2 || !wings || typeof wings.breakForOp !== "function") return false;
      wings.breakForOp([characterID], { atMs, reason: "member-lost", carry: false });
      return true;
    });

    // 3. the member's own flight: the old window's journey, plan, route and
    // rally destination end with the ship. A flight shared with other members
    // (the wing could not be left) is not theirs to reset.
    step(done, "flight", characterID, () => {
      const mover = moverOf();
      if (!mover) return false;
      const crew = Array.isArray(mover.members) ? mover.members.filter((entry) => entry && !entry.killed) : [];
      if (crew.length > 1) return false;
      const stale = mover.missionJourney || mover.intent || mover.corpRoute || mover.capsuleerDestination ||
        mover.opID || (mover.phase && String(mover.phase) !== "docked");
      if (!stale) return false;
      mover.missionJourney = null;
      mover.intent = null;
      mover.corpRoute = null;
      mover.capsuleerDestination = null;
      mover.opID = null;
      if (typeof flights.dockAt === "function") {
        const docked = flights.dockAt(characterID, 0, atMs);
        if (docked && docked.success === false) return docked;
        return true;
      }
      return typeof flights.saveFlight === "function"
        ? (flights.saveFlight(characterID, { missionJourney: null, intent: null, corpRoute: null, capsuleerDestination: null, opID: null }) || true)
        : true;
    });

    // 4. a work trip into skill range (out / home): the ship that flew it is gone.
    step(done, "work-trip", characterID, () => {
      if (!workTrips || typeof workTrips.abandon !== "function" || !corporationID) return false;
      const abandoned = workTrips.abandon(corporationID, characterID, "its ship was lost");
      if (abandoned && abandoned.success === false) return abandoned;
      return Boolean(abandoned && abandoned.data && abandoned.data.abandoned);
    });

    if (done.length && log && typeof log.info === "function") {
      log.info(`[PlayerCorpLossRelease] ${characterID} lost its ${(hull && hull.name) || "ship"}: released ${done.join(", ")}`);
    }
    return done;
  }

  return Object.freeze({ release });
}

module.exports = { createLossRelease };
