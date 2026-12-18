"use strict";

// Work trips: travel into skill range (corp work queue phase 2, 2.5b, step
// P2-1b). Work nobody is in range of is done by a member who flies out to a
// station from which its skills reach the work (lib/jobs/workRange
// nearestInRange: only as far as it needs, the work's own station when its
// range is 0), does the work there, and flies home. The trip is one ledger
// hold of kind "travel" (a trip kind: the member's idle window is cut from the
// trip's start until it is home, lib/members/workHolds).
//
//   handle(action, fn)
//       registers what a trip does on arrival: fn(corpID, member, payload,
//       { stationID, key, resumed }) -> (Promise of) { success, errorMsg }.
//       member is { memberID }; stationID the station it stands at; key the
//       trip's ref. The action must be keyed by its own records: after a
//       restart in "working" it is asked again with resumed: true and must
//       not do its work twice (an install claim, a delivery). { retry: true }
//       (no success): the work is under way but not done (a claim saved, its
//       install not yet recorded); the member stays, held, and the action is
//       asked again (resumed) on the next pass.
//   start(corpID, member, { toStationID, ref, label, then: { action, payload } })
//       -> { success, ref (the trip's store path), errorMsg }
//       holds the member (kind "travel", ref; the same ref the work queue's
//       dispatcher took is a no-op), saves the trip, then sets the member
//       moving (startMove with the trip marker), timed by jumps like the
//       other trips (TRIP_BASE_MS plus TRIP_PER_JUMP_MS a jump, each way).
//   tick(corpID) -> Promise<{ acted, home }>
//       once a pass (a producer of the corp pass, before the dispatcher):
//       a trip whose member landed runs its action, then flies home; one
//       whose member is home again ends and lets the member go.
//   active(corpID) -> [{ memberID, kind: "travel", ref, label }]  (ledger source)
//   tripOf(corpID, memberID) -> the trip record or null
//   has(corpID, memberID, ref) -> whether that trip is still under way
//   describeMember(corpID, memberID) -> text or null
//   abandon(corpID, memberID, why) -> { success, data: { abandoned } }
//       item 87 fixR13b: the member's ship was lost on the way out or home
//       (recordLoss podded it): the trip ends and the member is let go. A trip
//       that is "working" is never abandoned (the member is docked at the stop,
//       so no ship was lost); nothing is booked, the work's own records stay.
//
// Saved at /workTrips/<corpID>/<characterID>, written before each step (the
// outbox rule every stage record follows):
//
//   out       saved, then the member sets off; on landing at toStationID
//             the stage becomes "working" first, then the action runs
//   working   the action runs (asked again, resumed, after a restart here)
//   home      saved with the action's result, then the member flies back to
//             the station it left; landing there ends the trip
//
// deps: { repo, table, ledger, startMove(characterID, target, { trip, durationMs })
// (lib/lu/playerCorpMemberShips startMove), whereIs(characterID) -> { docked,
// stationID } | null, jumpsBetween(fromStationID, toStationID) -> jumps | null,
// systemOf(stationID), onArrive(corpID, memberID, stationID) (optional, called
// when a member lands at the trip's stop), now, log }.

const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../jobs/couriers");

const PLANNING_TABLE = "playerCorpPlanning";
const KIND = "travel";
const STAGES = new Set(["out", "working", "home"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createWorkTrips(deps = {}) {
  const { repo, ledger } = deps;
  if (!repo || !ledger) throw new TypeError("createWorkTrips requires repo and ledger");
  if (typeof deps.startMove !== "function" || typeof deps.whereIs !== "function") throw new TypeError("createWorkTrips requires startMove and whereIs");
  const table = deps.table || PLANNING_TABLE;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const jumpsBetween = typeof deps.jumpsBetween === "function" ? deps.jumpsBetween : () => null;
  const systemOf = typeof deps.systemOf === "function" ? deps.systemOf : () => 0;
  const actions = new Map();
  // "<corpID>:<characterID>" of the trips whose action is running in this process.
  const acting = new Set();

  const warn = (message) => {
    if (log) log.warn(`[trips] ${message}`);
  };
  const info = (message) => {
    if (log && typeof log.info === "function") log.info(`[trips] ${message}`);
  };
  const pathOf = (corpID, memberID) => `/workTrips/${corpID}/${memberID}`;

  function valid(record) {
    return Boolean(record && typeof record === "object" && record.ref && STAGES.has(record.stage) && toPositiveInt(record.characterID, 0));
  }

  function read(corpID, memberID) {
    try {
      const result = repo.read(table, pathOf(corpID, memberID));
      return result && result.success === true && valid(result.data) ? result.data : null;
    } catch (error) {
      warn(`corp=${corpID} member=${memberID} trip unreadable: ${error.message}`);
      return null;
    }
  }

  function list(corpID) {
    try {
      const result = repo.read(table, `/workTrips/${corpID}`);
      const data = result && result.success === true && result.data && typeof result.data === "object" ? result.data : {};
      if (valid(data)) return [data];
      return Object.values(data).filter(valid).sort((a, b) => a.characterID - b.characterID);
    } catch (error) {
      warn(`corp=${corpID} trips unreadable: ${error.message}`);
      return [];
    }
  }

  function write(record) {
    try {
      const result = repo.write(table, pathOf(record.corporationID, record.characterID), record);
      return !(result && result.success === false);
    } catch (error) {
      warn(`corp=${record.corporationID} member=${record.characterID} trip not saved: ${error.message}`);
      return false;
    }
  }

  function remove(record) {
    try {
      repo.remove(table, pathOf(record.corporationID, record.characterID));
    } catch (error) {
      warn(`corp=${record.corporationID} member=${record.characterID} trip not removed: ${error.message}`);
    }
  }

  function letGo(corpID, memberID, ref) {
    try {
      const released = ledger.release(corpID, memberID, ref);
      if (released && released.success === false) warn(`corp=${corpID} member=${memberID} hold ${ref} not released: ${released.errorMsg}`);
    } catch (error) {
      warn(`corp=${corpID} member=${memberID} hold ${ref} not released: ${error.message}`);
    }
  }

  function where(memberID) {
    try {
      return deps.whereIs(memberID) || null;
    } catch (_) {
      return null;
    }
  }

  function legMsOf(fromStationID, toStationID) {
    let count = null;
    try {
      count = jumpsBetween(fromStationID, toStationID);
    } catch (_) {
      count = null;
    }
    const jumps = Number.isFinite(Number(count)) && Number(count) > 0 ? Math.trunc(Number(count)) : 0;
    return { jumps: count === null ? null : jumps, legMs: TRIP_BASE_MS + TRIP_PER_JUMP_MS * jumps };
  }

  // A member landed at a trip's stop (before its work): deps.onArrive(corpID,
  // memberID, stationID), e.g. the corp has now seen that station's region.
  function arrived(corpID, memberID, stationID) {
    if (typeof deps.onArrive !== "function") return;
    try {
      deps.onArrive(corpID, memberID, stationID);
    } catch (error) {
      warn(`corp=${corpID} member=${memberID} arrival hook failed: ${error.message}`);
    }
  }

  function handle(action, fn) {
    if (!action || typeof fn !== "function") throw new TypeError("handle requires an action name and a function");
    actions.set(String(action), fn);
  }

  function move(record, home) {
    const target = home ? null : { stationID: record.toStationID, solarSystemID: record.toSystemID || null };
    try {
      return deps.startMove(record.characterID, target, { trip: { ref: record.ref, ...(home ? { home: true } : {}) }, durationMs: record.legMs }) ||
        { success: false, errorMsg: "NO_ANSWER" };
    } catch (error) {
      return { success: false, errorMsg: error.message };
    }
  }

  function start(corporationID, member, request = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const memberID = toPositiveInt(member && (member.memberID || member.characterID), 0);
    const toStationID = toPositiveInt(request.toStationID, 0);
    const ref = String(request.ref || "");
    const then = request.then && typeof request.then === "object" ? request.then : null;
    if (!corpID || !memberID || !toStationID || !ref || !then) return { success: false, errorMsg: "WORK_TRIP_INVALID" };
    if (!actions.has(String(then.action))) return { success: false, errorMsg: "WORK_TRIP_ACTION_UNKNOWN" };
    const existing = read(corpID, memberID);
    if (existing) {
      if (existing.ref === ref) return { success: true, ref: pathOf(corpID, memberID) };
      return { success: false, errorMsg: "MEMBER_ON_TRIP" };
    }
    const at = where(memberID);
    if (!at || !at.docked || !toPositiveInt(at.stationID, 0)) return { success: false, errorMsg: "MEMBER_NOT_DOCKED" };
    const fromStationID = toPositiveInt(at.stationID, 0);
    const label = String(request.label || "Work trip").slice(0, 120);
    const claimed = ledger.claim(corpID, memberID, { kind: KIND, ref, label });
    if (!claimed || !claimed.success) return { success: false, errorMsg: (claimed && claimed.errorMsg) || "LEDGER_REFUSED" };
    const { jumps, legMs } = legMsOf(fromStationID, toStationID);
    const record = {
      corporationID: corpID,
      characterID: memberID,
      ref,
      label,
      toStationID,
      toSystemID: toPositiveInt(systemOf(toStationID), 0) || null,
      fromStationID,
      jumps,
      legMs,
      then: { action: String(then.action), payload: then.payload === undefined ? null : then.payload },
      stage: "out",
      startedAtMs: now(),
    };
    if (!write(record)) {
      letGo(corpID, memberID, ref);
      return { success: false, errorMsg: "WORK_TRIP_NOT_SAVED" };
    }
    const moved = move(record, false);
    if (!moved.success) {
      remove(record);
      letGo(corpID, memberID, ref);
      return { success: false, errorMsg: moved.errorMsg || "WORK_TRIP_NO_MOVE" };
    }
    write({ ...record, movedAtMs: now() });
    info(`corp=${corpID} member=${memberID} ${ref}: flying ${jumps === null ? "?" : jumps} jumps to ${toStationID} (${label})`);
    return { success: true, ref: pathOf(corpID, memberID) };
  }

  function finish(record, why) {
    remove(record);
    letGo(record.corporationID, record.characterID, record.ref);
    info(`corp=${record.corporationID} member=${record.characterID} ${record.ref}: ${why}`);
  }

  // Item 87 fixR13b: a member that lost its ship while flying out or home ends its trip (the pod flies home on
  // its own; left alone the trip asked a ship-less member to fly out again every pass and kept the hold).
  function abandon(corporationID, memberID, why = "its ship was lost") {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    const record = corpID && member ? read(corpID, member) : null;
    if (!record || record.stage === "working") return { success: true, data: { abandoned: false } };
    finish({ ...record, corporationID: corpID }, why);
    return { success: true, data: { abandoned: true, ref: record.ref } };
  }

  // Saved as "home" before the member sets off, so a restart flies it back.
  function goHome(record, result) {
    const next = { ...record, stage: "home", result, homeAtMs: now() };
    if (!write(next)) return next;
    // Asked first even when it is home already: that takes the trip's marker
    // off its row, so nothing keeps steering it to the stop.
    const moved = move(next, true);
    const at = where(record.characterID);
    if (at && at.docked && toPositiveInt(at.stationID, 0) === record.fromStationID) {
      finish(next, "home again");
      return null;
    }
    if (!moved.success) warn(`corp=${record.corporationID} member=${record.characterID} ${record.ref}: not on its way home: ${moved.errorMsg}`);
    return next;
  }

  async function act(record, resumed) {
    const key = `${record.corporationID}:${record.characterID}`;
    if (acting.has(key)) return null;
    acting.add(key);
    try {
      const working = { ...record, stage: "working", workingAtMs: record.workingAtMs || now() };
      if (!write(working)) return null;
      const fn = actions.get(String(record.then && record.then.action));
      let result;
      if (!fn) {
        result = { success: false, errorMsg: "WORK_TRIP_ACTION_UNKNOWN" };
      } else {
        try {
          const answer = await fn(record.corporationID, { memberID: record.characterID }, record.then.payload,
            { stationID: record.toStationID, key: record.ref, resumed });
          result = { success: Boolean(answer && answer.success), ...(answer && answer.errorMsg ? { errorMsg: String(answer.errorMsg) } : {}) };
          if (!result.success && answer && answer.retry === true) {
            warn(`corp=${record.corporationID} member=${record.characterID} ${record.ref}: the work is not done yet (${result.errorMsg || "retry"}); asked again next pass`);
            return working;
          }
        } catch (error) {
          result = { success: false, errorMsg: error.message };
        }
      }
      if (!result.success) warn(`corp=${record.corporationID} member=${record.characterID} ${record.ref}: the work was not done: ${result.errorMsg || "refused"}`);
      return goHome(working, result);
    } finally {
      acting.delete(key);
    }
  }

  async function tick(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = { acted: 0, home: 0 };
    if (!corpID) return out;
    for (const record of list(corpID)) {
      const record0 = { ...record, corporationID: corpID };
      try {
        const at = where(record0.characterID);
        if (!at) {
          finish(record0, "its member is gone");
          continue;
        }
        const docked = Boolean(at.docked);
        const stationID = toPositiveInt(at.stationID, 0);
        if (record0.stage === "out") {
          if (docked && stationID === record0.toStationID) {
            arrived(corpID, record0.characterID, stationID);
            await act(record0, false);
            out.acted += 1;
          } else if (docked) {
            // Saved but never set off (a restart between the two): off now.
            const moved = move(record0, false);
            if (moved.success) write({ ...record0, movedAtMs: now() });
            else warn(`corp=${corpID} member=${record0.characterID} ${record0.ref}: not on its way: ${moved.errorMsg}`);
          }
        } else if (record0.stage === "working") {
          // A restart cut the action off: asked again (it is keyed), then home.
          if (!acting.has(`${corpID}:${record0.characterID}`)) {
            await act(record0, true);
            out.acted += 1;
          }
        } else if (docked && stationID === record0.fromStationID) {
          move(record0, true); // a marker still on the row goes (none: refused, harmless)
          finish(record0, "home again");
          out.home += 1;
        } else if (docked) {
          const moved = move(record0, true);
          // The marker went with an earlier landing: nothing left to fly.
          if (!moved.success && moved.errorMsg === "PLAYER_CORP_WORK_TRIP_NOT_FOUND") {
            finish(record0, "home again");
            out.home += 1;
          } else if (!moved.success) {
            warn(`corp=${corpID} member=${record0.characterID} ${record0.ref}: not on its way home: ${moved.errorMsg}`);
          }
        }
      } catch (error) {
        warn(`corp=${corpID} member=${record0.characterID} trip step failed: ${error.message}`);
      }
    }
    return out;
  }

  function active(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    return corpID ? list(corpID).map((record) => ({ memberID: toPositiveInt(record.characterID, 0), kind: KIND, ref: record.ref, label: record.label || null })) : [];
  }

  function tripOf(corporationID, memberID) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    return corpID && member ? read(corpID, member) : null;
  }

  function has(corporationID, memberID, ref) {
    const trip = tripOf(corporationID, memberID);
    return Boolean(trip && trip.ref === String(ref || ""));
  }

  function describeMember(corporationID, memberID) {
    const trip = tripOf(corporationID, memberID);
    if (!trip) return null;
    const what = trip.label || "corp work";
    if (trip.stage === "home") return `flying home from a work trip (${what})`;
    if (trip.stage === "working") return `on a work trip: ${what}`;
    return `flying out on a work trip: ${what}`;
  }

  if (typeof ledger.registerSource === "function") ledger.registerSource("workTrips", active, [KIND]);

  return Object.freeze({ abandon, active, describeMember, handle, has, start, tick, tripOf });
}

module.exports = { WORK_TRIP_KIND: KIND, createWorkTrips };
