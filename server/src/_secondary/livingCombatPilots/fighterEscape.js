"use strict";

// Fighter escape (design sec 2, 'Fighter escape'; brief item 5): an LU fighter group that decided to LEAVE gets out the
// way a player would, with the same rules as TQ.
//
//   scrammed                    keep fighting (reason=stay) - a scrambled hull cannot warp, so it fights on
//   pointed by a disruptor only burn away from the pointers until the point drops, then warp (reason=burnOut)
//   not pointed, no weapons timer   warp to a station it may dock at and dock (reason=dock)
//   not pointed, weapons timer      warp to a celestial it has not used in the last ten minutes (reason=warp);
//                                   a timer forbids the dock
// Station order is the 28 Oct rule (deps.stations: route/berth station, own faction, any NPC station, never a conflict
// opponent's; a pirate may use another pirate faction's). Warp and dock are BASE's facade (warpFlightTo, dockFlight).
//
// One plan per flight, in memory only (a Map keyed by flight id; never a field on the saved flight). It runs in front of
// the combat pin like the worker escape: physical() answers "done" (the travel machine does nothing more this tick),
// "free" (run the machine without the pin: the flight is leaving) or null (not escaping, or staying to fight).
//
// Deps: PHASE, live(runtime, flight), landed(runtime, flight), controller(entityID), scrambleStatus(entity),
//       hasWeaponsTimer(entity, nowMs), stations(scene, route, flight, lead), celestials(scene), unit(flightID, nowMs),
//       warp(runtime, flight, target, rangeMeters, nowMs), dock(runtime, route, flight, stationID, nowMs),
//       replan(runtime, route, flight, scene, nowMs), burn(scene, entities, attackerPositions), attackers(scene, flight),
//       mark(flight), log(fields), onChange(flightID, state)  state: "leaving" | "staying" | "ended"
//       callOpen(flight) (optional): the wing's own help call is still open (AMENDMENT 2 hold condition)
//
// AMENDMENT 2 (SPEC-journey-leave-holds-fire, IPL F1-F7): a wing that landed at its escape celestial does not route straight
// back to the grid it left while the stronger attacker is still there. The plan remembers the left grid (memory only, in the
// plan entry, never on the flight) and SHELTERS at the celestial (no end, no replan) while leftGridHolds; then it ends and
// replans as before. Re-checked at the existing pass (every ~2 s), no timer, no dirty mark; at most 10 min from the leave.

const CELESTIAL_REUSE_MS = 10 * 60_000;
const STATION_LANDING_METERS = 2_000;
const CELESTIAL_LANDING_METERS = 30_000;
const MIN_WARP_METERS = 1_000_000;
const WAIT_MS = 1_000;
const SCRAM_STATUS = 2;     // a scrambler is +2, a disruptor +1 (TQ)
const MAX_PLANS = 256;
// While a plan is LEAVING, its hulls carry the same scene-time movement lease as the worker escape (flightEscapeUntilMs,
// read by npcEngagementPolicy.flightOwnsMovement): the behaviour loop then gives them no movement of its own, which
// otherwise stopped / ran them every tick against the plan's warp and burn (IPL + CPL, 1 Nov 2026). Not while staying
// (scrammed): then the hull fights and the loop flies it. Renewed every pass; it runs out when the plan ends.
const MOVEMENT_LEASE_MS = 6_000;
// AMENDMENT 2: the left grid is skipped while an attacker of the leave is still on it AND (under 3 min since the leave OR the
// wing's help call is still open); never longer than 10 min from the leave (hard cap, IPL + CPL 3 Nov 2026).
const LEFT_GRID_HOLD_MS = 3 * 60_000;
const LEFT_GRID_CAP_MS = 10 * 60_000;
const LEFT_GRID_METERS = 250_000;     // one bubble: 'on that grid' (destiny/visibility BUBBLE_RADIUS_METERS)
const SHELTER_RECHECK_MS = 2_000;     // the hold re-checks on the flight's own next pass (LU Perf 3)

const distance = (a, b) => Math.hypot((a?.x || 0) - (b?.x || 0), (a?.y || 0) - (b?.y || 0), (a?.z || 0) - (b?.z || 0));

// THE one rule for 'no return to the left grid' (pure; plan flights here, a journey flight in its own later commit).
//   left: { position, atMs }   the wing's centre on the grid it left, and when it left
//   attackerPositions: where the attackers of that leave are now (missing = gone)
// Holds while one of them is within one grid of the left position AND (under 3 min OR the wing's call is open), < 10 min.
function leftGridHolds(left, attackerPositions, nowMs, callOpen = false) {
  if (!left || !left.position || !Number.isFinite(Number(left.atMs))) return false;
  const age = Number(nowMs) - Number(left.atMs);
  if (age >= LEFT_GRID_CAP_MS) return false;
  if (!(age < LEFT_GRID_HOLD_MS || callOpen === true)) return false;
  return (attackerPositions || []).some(p => p && distance(p, left.position) <= LEFT_GRID_METERS);
}

function centreOf(ships) {
  const list = (ships || []).filter(ship => ship && ship.position);
  if (!list.length) return null;
  const sum = list.reduce((c, ship) => ({ x: c.x + (Number(ship.position.x) || 0), y: c.y + (Number(ship.position.y) || 0),
    z: c.z + (Number(ship.position.z) || 0) }), { x: 0, y: 0, z: 0 });
  return { x: sum.x / list.length, y: sum.y / list.length, z: sum.z / list.length };
}

function createFighterEscape(d) {
  const { PHASE } = d;
  const plans = new Map();     // flightID -> plan
  const recent = new Map();    // flightID -> [{ itemID, atMs }] celestials used
  const leased = new Set();    // flightIDs whose hulls carry the movement lease (cleared at once when the plan stops leaving)
  const counters = { ordered: 0 };

  // [LivingPilot] state=leave->escape_<reason> reason=<dock|warp|burnOut|stay>: the target differs per reason so the
  // pilot log's "same state twice" filter keeps a burnOut that is followed by a warp.
  function note(plan, flight, reason, extra) {
    try {
      d.log?.({ flightID: flight.flightID, entityID: plan.leadEntityID || 0, systemID: flight.currentSystemID,
        from: "leave", to: `escape_${reason}`, reason, involved: true, extra });
    } catch (_) { /* logging only */ }
  }

  function wait(flight, now, reason, ms = WAIT_MS) {
    flight.nextTransitionAtMs = now + ms;
    flight.lastTransitionReason = reason;
    d.mark(flight);
    return "done";
  }

  // The shelter's own wait: the next pass in ~2 s, no dirty mark (nothing saved changed; LU Perf 1).
  function hold(flight, now, reason) {
    flight.nextTransitionAtMs = now + SHELTER_RECHECK_MS;
    flight.lastTransitionReason = reason;
    return "done";
  }

  function end(flightID, reason) {
    const plan = plans.get(flightID);
    if (!plan) return;
    plans.delete(flightID);
    d.onChange?.(flightID, "ended", reason);
    if (reason === "evicted") {
      try {
        d.log?.({ flightID, entityID: plan.leadEntityID || 0, systemID: plan.systemID,
          from: "leave", to: "escape_ended", reason, involved: true });
      } catch (_) { /* logging only */ }
    }
  }

  // Start (or keep) leaving. Idempotent.
  function order(flight, nowMs, { reason = "assess" } = {}) {
    if (!flight || !flight.flightID) return false;
    if (plans.has(flight.flightID)) return false;
    if (plans.size >= MAX_PLANS) end(plans.keys().next().value, "evicted");
    plans.set(flight.flightID, { systemID: Number(flight.currentSystemID), startedAtMs: nowMs, state: "leaving",
      targetID: 0, targetKind: null, reason, burning: false, left: null, sheltering: false });
    counters.ordered += 1;
    d.onChange?.(flight.flightID, "leaving", reason);
    return true;
  }

  // The group decided to fight (or the fight is over).
  function cancel(flightID, reason = "cancelled") {
    end(flightID, reason);
    recent.delete(flightID);
  }

  const active = flightID => plans.has(flightID);

  function pickStation(scene, route, flight, lead) {
    return (d.stations(scene, route, flight, lead) || [])[0] || null;
  }

  function pickCelestial(scene, flight, lead, now) {
    const used = new Set((recent.get(flight.flightID) || []).filter(c => now - c.atMs < CELESTIAL_REUSE_MS).map(c => c.itemID));
    const list = (d.celestials(scene) || []).filter(c => !used.has(Number(c.itemID)) &&
      distance(c.position, lead.position) > (Number(c.radius) || 0) + MIN_WARP_METERS)
      .sort((a, b) => Number(a.itemID) - Number(b.itemID));
    if (!list.length) return null;
    return list[Math.min(list.length - 1, Math.floor(d.unit(flight.flightID, now) * list.length))];
  }

  function remember(flightID, itemID, now) {
    const list = (recent.get(flightID) || []).filter(c => now - c.atMs < CELESTIAL_REUSE_MS);
    list.push({ itemID: Number(itemID), atMs: now });
    recent.set(flightID, list.slice(-8));
    if (recent.size > MAX_PLANS) recent.delete(recent.keys().next().value);
  }

  // Returns "done" | "free" | null.
  function physical(runtime, route, flight, scene, now) {
    const result = step(runtime, route, flight, scene, now);
    const plan = plans.get(flight.flightID);
    if (plan && plan.state !== "staying") {
      const until = (Number(scene?.getCurrentSimTimeMs?.()) || now) + MOVEMENT_LEASE_MS;
      for (const ship of d.live(runtime, flight)) ship.flightEscapeUntilMs = until;
      leased.add(flight.flightID);
    } else if (leased.delete(flight.flightID)) {
      // Staying to fight, or the plan ended: the behaviour loop flies the hulls again at once, not up to 6 s later (CPL).
      for (const ship of d.live(runtime, flight)) ship.flightEscapeUntilMs = 0;
    }
    return result;
  }

  function step(runtime, route, flight, scene, now) {
    const plan = plans.get(flight.flightID);
    if (!plan) return null;
    // A hunt that became active on these hulls (d.exempt) calls the escape off: they skip the check like a help-call wing.
    if (d.exempt && d.exempt(flight)) { end(flight.flightID, "hunt-exempt"); return null; }
    if (plan.systemID !== Number(flight.currentSystemID)) { end(flight.flightID, "left-system"); return null; }
    const ships = d.live(runtime, flight);
    if (!ships.length) { end(flight.flightID, "no-ships"); return null; }
    plan.leadEntityID = ships[0].itemID;
    // The grid it leaves: the wing's centre at the first pass of the plan (it is still there), and the leave time.
    if (!plan.left && !plan.targetID) plan.left = { position: centreOf(ships), atMs: plan.startedAtMs };
    const status = Math.max(0, ...ships.map(ship => Number(d.scrambleStatus(ship)) || 0));

    // Scrambled: it cannot warp, so it fights (the pin holds it on the grid; the hull's guns come back on).
    if (status >= SCRAM_STATUS) {
      if (plan.state !== "staying") { plan.state = "staying"; note(plan, flight, "stay"); d.onChange?.(flight.flightID, "staying", "stay"); }
      return null;
    }
    if (plan.state === "staying") { plan.state = "leaving"; d.onChange?.(flight.flightID, "leaving", "scram-dropped"); }

    let landed = d.landed(runtime, flight);
    // Owner F1 R4 (00, c1-weaker run 194633): a wing still aligning on its own patrol or tour warp when it decided to leave kept
    // that warp (this step only waited for it to land), so it left by the patrol warp, not by its escape. Before the escape has
    // chosen a place, the open orders are cancelled and the escape plans the whole wing's way out.
    if (!landed && !plan.targetID && d.cancelPending && d.cancelPending(runtime, flight) > 0) landed = d.landed(runtime, flight);
    // On the way to a place it chose: the travel machine issues and lands the warp.
    // Aligning for that warp counts as on the way (IPL, 1 Nov 2026): it used to re-plan the warp every pass while aligning, so the
    // orders never came due and a leaving wing never warped (the behaviour loop's own flee run had hidden it).
    // A disruptor that lands while it aligns still sends it to the burn below (CPL, 1 Nov 2026).
    if (plan.targetID && (!landed || (flight.phase === PHASE.ALIGNING && status === 0))) return "free";

    // Pointed by a disruptor only: burn away from the pointers; warp once the point drops.
    if (status > 0) {
      if (!plan.burning) { plan.burning = true; note(plan, flight, "burnOut"); }
      d.burn(scene, ships, d.attackers?.(scene, flight) || []);
      return wait(flight, now, "fighter-escape-burning");
    }
    plan.burning = false;

    const timer = ships.some(ship => d.hasWeaponsTimer(ship, now));
    if (plan.targetID && landed) {
      if (plan.targetKind === "station") {
        if (timer) return wait(flight, now, "fighter-escape-weapons-timer");
        const docked = d.dock(runtime, route, flight, plan.targetID, now);
        if (docked && docked.success) { end(flight.flightID, "dock"); return "done"; }
        plan.targetID = 0;               // too far / refused: choose again below
      } else {
        // AMENDMENT 2: not straight back while the attacker is still on the grid it left. A roaming gang is handed back to its
        // group at the landing (no route replan, SPEC-roaming-leave-escapes G2), so it never shelters.
        const attackers = plan.left && !flight.roamingGroupID ? (d.attackers?.(scene, flight) || []) : [];
        const holds = attackers.length > 0 && leftGridHolds(plan.left, attackers, now, d.callOpen?.(flight) === true);
        const followed = (plan.sheltering || holds) && attackers.some(p => ships.some(ship => distance(ship.position, p) <= LEFT_GRID_METERS));
        if (followed) {
          // F4: an attacker is on the shelter grid: not a sitting duck, choose a new exit at once (below).
          plan.targetID = 0; plan.targetKind = null; plan.sheltering = false;
        } else if (holds) {
          if (!plan.sheltering) { plan.sheltering = true; note(plan, flight, "shelter", { target: plan.targetID }); }
          return hold(flight, now, "fighter-escape-sheltering");
        } else {
          // Landed at the celestial: out of the fight (or the left grid is clear / its time is up). It carries on from here.
          end(flight.flightID, "warp");
          d.replan(runtime, route, flight, scene, now);
          return "done";
        }
      }
    }
    if (!landed) return wait(flight, now, "fighter-escape-landing");

    const lead = ships[0];
    if (!timer) {
      const station = pickStation(scene, route, flight, lead);
      if (station) {
        // Already at the station's door: dock where it stands.
        const reach = (Number(station.radius) || 0) + 10_000;
        if (ships.every(ship => distance(ship.position, station.position) <= reach)) {
          const docked = d.dock(runtime, route, flight, Number(station.itemID), now);
          if (docked && docked.success) { note(plan, flight, "dock", { target: Number(station.itemID) }); end(flight.flightID, "dock"); return "done"; }
        }
        const warped = d.warp(runtime, flight, Number(station.itemID), STATION_LANDING_METERS, now);
        if (warped && warped.success) {
          plan.targetID = Number(station.itemID); plan.targetKind = "station";
          note(plan, flight, "dock", { target: plan.targetID });
          return "done";
        }
      }
    }
    const celestial = pickCelestial(scene, flight, lead, now);
    if (celestial) {
      const warped = d.warp(runtime, flight, Number(celestial.itemID), CELESTIAL_LANDING_METERS, now);
      if (warped && warped.success) {
        plan.targetID = Number(celestial.itemID); plan.targetKind = "celestial";
        remember(flight.flightID, celestial.itemID, now);
        note(plan, flight, "warp", { target: plan.targetID });
        return "done";
      }
    }
    return wait(flight, now, "fighter-escape-no-exit", 2_000);
  }

  function reset() {
    for (const flightID of plans.keys()) end(flightID, "reset");
    recent.clear(); leased.clear();
  }

  return { order, cancel, active, physical, reset, counters,
    size: () => plans.size, recentSize: () => recent.size, _testing: { SCRAM_STATUS } };
}

module.exports = { createFighterEscape, leftGridHolds, CELESTIAL_REUSE_MS, SCRAM_STATUS, LEFT_GRID_HOLD_MS, LEFT_GRID_CAP_MS,
  LEFT_GRID_METERS };
