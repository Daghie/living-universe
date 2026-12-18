"use strict";

// A hired mining crew's booster parks where its bursts reach the miners.
//
// On the hireling scheduler's pass, for each mining crew on grid with a Porpoise,
// Orca or Rorqual: read the crew's field and hulls (miningNpcOperations
// describeManagedCrewField), ask industrialHirelingBoosterPlanner where the
// boosters belong, and give them a move order (setManagedCrewShipOrders) only when
// that point changes. Miners working a rock out of every booster's reach get a mine
// order for a rock inside it while there is one, and resume after.
//
// The employer's own orders from LU Command share the crew's order book and win:
// a hull holding an order this did not give is left alone. Plan state lives here,
// per fleet, in memory: a crew back on grid plans afresh, and a fleet gone from the
// pass is forgotten. Without a booster, or with nobody on grid, nothing happens.
// Never throws.

const { planBoosters, reachForHull } = require("./industrialHirelingBoosterPlanner");

const PLAN_EVERY_MS = 10_000;
// An ordered point this close to the planned one is the same order.
const SAME_POINT_M = 1;
// crewShipOrders counts a move as arrived within 2 km (ARRIVED_METERS) and drops it
// after a few refusals: a booster farther than this with no order left has lost it.
const LOST_MOVE_M = 2_000;
// A lost move is re-sent at most this often.
const RESEND_EVERY_MS = 30_000;
// The fleet states in which the crew works its field (as LU Command's grid reads
// them): a crew retreating, departing or delivering is not positioned, since its
// orders were cleared when it left the site.
const WORKING_STATES = new Set(["mining", "hauling", "haulereturn"]);

function samePoint(a, b) {
  return Boolean(a && b) && Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= SAME_POINT_M;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function createBoosterPositioning({ miningOperations, log = () => {} } = {}) {
  const crews = new Map(); // fleetID -> plan state

  function available() {
    return Boolean(miningOperations) &&
      typeof miningOperations.describeManagedCrewField === "function" &&
      typeof miningOperations.setManagedCrewShipOrders === "function";
  }

  function order(label, fleetID, owner, entityIDs, shipOrder, nowMs) {
    let result = null;
    try {
      result = miningOperations.setManagedCrewShipOrders(fleetID, entityIDs, shipOrder, { ...owner, nowMs });
    } catch (error) {
      log(`${label}: ${shipOrder.kind} order for ${entityIDs.join(",")} failed (${error && error.message})`);
      return false;
    }
    if (!result || result.success !== true) {
      log(`${label}: ${shipOrder.kind} order for ${entityIDs.join(",")} refused (${result && result.errorMsg})`);
      return false;
    }
    return true;
  }

  // One pass for one crew. Returns the plan when it ran, else null. The field is
  // read at most once per PLAN_EVERY_MS a fleet, whatever it holds.
  function step(label, fleetID, owner, nowMs) {
    if (!available() || !(fleetID > 0)) return null;
    let crew = crews.get(fleetID);
    if (crew && nowMs < crew.nextAtMs) return null;
    if (!crew) {
      crew = { nextAtMs: 0, state: null, ordered: {}, pendingRelease: {}, resentAtMs: {} };
      crews.set(fleetID, crew);
    }
    crew.nextAtMs = nowMs + PLAN_EVERY_MS;
    let field = null;
    try {
      field = miningOperations.describeManagedCrewField(fleetID, owner);
    } catch (error) {
      log(`${label}: crew field not read (${error && error.message})`);
      return null;
    }
    if (!field || !WORKING_STATES.has(field.state)) return null;
    const boosterHulls = (field.boosters || [])
      .map((hull) => ({ ...hull, reach: reachForHull(hull.typeName) }))
      .filter((hull) => hull.reach > 0);
    const orders = field.orders || {};
    // A steer the order book no longer holds (the mining tick dropped it, or the
    // employer replaced it) is not a steer: the planner may steer that miner again.
    if (crew.state && crew.state.steered) {
      for (const [id, rockID] of Object.entries(crew.state.steered)) {
        const current = orders[id];
        if (!(current && current.kind === "mine" && Number(current.targetID) === Number(rockID))) {
          delete crew.state.steered[id];
        }
      }
    }
    const steeredBefore = { ...((crew.state && crew.state.steered) || {}) };
    const rockIDs = new Set((field.rocks || []).map((rock) => rock.id));

    const foreign = new Set();
    const warping = new Set();
    const boosters = [];
    for (const hull of boosterHulls) {
      const current = orders[hull.id] || null;
      const ours = crew.ordered[hull.id];
      if (current && !(current.kind === "move" && samePoint(current.point, ours))) {
        foreign.add(hull.id);
        delete crew.ordered[hull.id]; // plan afresh from where it ends up
        continue;
      }
      if (hull.warping) {
        warping.add(hull.id);
        continue;
      }
      boosters.push({ id: hull.id, reach: hull.reach, position: hull.position, lost: !current });
    }
    // A miner under the employer's order is never steered: the planner's holding.
    const miners = (field.miners || []).map((miner) => ({
      id: miner.id,
      position: miner.position,
      rockID: rockIDs.has(miner.targetID) ? miner.targetID : 0,
      holding: Boolean(orders[miner.id]) && !steeredBefore[miner.id],
    }));
    if (boosters.length === 0) {
      if (warping.size > 0) return null; // warping in: its plan resumes when it lands
      // The boosters are gone (destroyed), or all fly the employer's orders now, so the
      // points the miners were steered towards no longer hold: hand them back.
      for (const [id, rock] of Object.entries(steeredBefore)) crew.pendingRelease[id] = rock;
      if (crew.state) crew.state.steered = {};
      releasePending(label, fleetID, owner, crew, field, nowMs);
      return null;
    }

    const plan = planBoosters({
      rocks: (field.rocks || []).map((rock) => ({ id: rock.id, position: rock.position, ore: rock.oreM3 })),
      miners,
      boosters,
      state: crew.state,
      nowMs,
    });
    // A booster sitting this pass out mid-warp keeps its point and dwell: the
    // planner only carries the boosters it was given.
    const before = crew.state && crew.state.boosters;
    for (const id of warping) {
      if (before && before[id] && !plan.state.boosters[id]) plan.state.boosters[id] = before[id];
    }
    crew.state = plan.state;

    for (const booster of plan.boosters) {
      if (!booster.anchor) continue;
      const hull = boosters.find((entry) => entry.id === booster.id);
      const sameAsOrdered = samePoint(crew.ordered[booster.id], booster.anchor);
      if (sameAsOrdered) {
        // A move the order book dropped (a hull mid-warp refused it): re-send, not
        // more than once per RESEND_EVERY_MS.
        const lost = hull && hull.lost && distance(hull.position, booster.anchor) > LOST_MOVE_M;
        if (!lost || nowMs - (crew.resentAtMs[booster.id] || 0) < RESEND_EVERY_MS) continue;
        crew.resentAtMs[booster.id] = nowMs;
      }
      if (order(label, fleetID, owner, [booster.id], { kind: "move", point: booster.anchor }, nowMs)) {
        crew.ordered[booster.id] = booster.anchor;
        if (!sameAsOrdered) log(`${label}: booster ${booster.id} to its burst point (${booster.reason})`);
      }
    }
    for (const steer of plan.steer) {
      if (order(label, fleetID, owner, [steer.minerID], { kind: "mine", targetID: steer.rockID }, nowMs)) {
        delete crew.pendingRelease[steer.minerID];
      } else {
        // Refused: the planner may try again after its cooldown.
        delete crew.state.steered[steer.minerID];
      }
    }
    // The planner has forgotten released miners; they stay tracked here until their
    // resume goes through.
    for (const minerID of plan.release) crew.pendingRelease[minerID] = steeredBefore[minerID];
    releasePending(label, fleetID, owner, crew, field, nowMs);
    return plan;
  }

  // resume for each miner this steered and still holds, one at a time so a failing
  // call loses none of the others. A miner whose order is no longer the mine order
  // this gave (the employer's, or gone) is simply forgotten. A miner the field no
  // longer shows (off the scene, or destroyed) gets one resume, whatever it returns:
  // its mine order would otherwise outlive this and read as the employer's later.
  function releasePending(label, fleetID, owner, crew, field, nowMs) {
    const present = new Set((field.miners || []).map((miner) => miner.id));
    for (const key of Object.keys(crew.pendingRelease)) {
      const minerID = Number(key);
      if (!present.has(minerID)) {
        order(label, fleetID, owner, [minerID], { kind: "resume" }, nowMs);
        delete crew.pendingRelease[key];
        continue;
      }
      const current = (field.orders || {})[minerID] || null;
      if (!(current && current.kind === "mine" && Number(current.targetID) === Number(crew.pendingRelease[key]))) {
        delete crew.pendingRelease[key];
        continue;
      }
      if (order(label, fleetID, owner, [minerID], { kind: "resume" }, nowMs)) delete crew.pendingRelease[key];
    }
  }

  // Whether this still owes a crew a release: miners it steered or is releasing.
  // The runtime keeps calling step for such a fleet after its boosters are gone.
  function tracks(fleetID) {
    const crew = crews.get(fleetID);
    if (!crew) return false;
    const steered = crew.state && crew.state.steered;
    return Object.keys(crew.pendingRelease).length > 0 || Boolean(steered && Object.keys(steered).length > 0);
  }

  // Forget the plans of fleets the last pass did not see.
  function retain(fleetIDs) {
    const keep = new Set(fleetIDs);
    for (const fleetID of crews.keys()) if (!keep.has(fleetID)) crews.delete(fleetID);
  }

  return { available, retain, step, tracks, _crews: crews };
}

module.exports = { LOST_MOVE_M, PLAN_EVERY_MS, RESEND_EVERY_MS, WORKING_STATES, createBoosterPositioning };
