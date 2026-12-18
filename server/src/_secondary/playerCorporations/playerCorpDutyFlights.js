"use strict";

// Item 87 lane B, phase P2: the combat, explorer and salvage flights.
//
// A role flight is the same mover lane A's createCorpFlights(deps) owns
// (corp:<characterID>, family corp_work, outside state.flights); this module
// only decides WHERE it goes and when it comes back. The rule (owner Q4/Q7,
// design §3): no fight is faked - combat, explorer and salvage pilots warp to
// an empty deep-space point in the system their window's work is in, hold
// there for the window, then fly home on the legal route and dock.
//
// The point is a synthetic "coordinates" anchor (kind coordinates, a negative
// anchorID that no scene item can carry), deterministic per character, window
// serial and system, so a restart recomputes the same point. It has no site
// entity: nothing spawns at it but the corp hulls themselves.
//
// The anchor is handed to createMissionTravel through the mover field it
// already resolves for movers outside site work (`capsuleerDestination`, the
// capsuleer-recovery precedent, livingMissionTravel.js getAnchor), and the
// home route through `corpRoute` (the corp port set's getRoute). Both are
// rebuilt by restore() when a saved flight is re-created after a restart.
//
// The window start intent is saved on the member simulation row by lane A's
// window-start pass (row.flight.intent, the ONE re-read+merge writer); the
// settle reads it and never re-plans (design §3). This module writes the
// intent into the mover and asks createCorpFlights to persist it.

const ONE_AU_IN_METERS = 149_597_870_700;
// Share of a mission window the run at the duty point may take; the rest is the
// flight back to the agent's station to deliver.
const MISSION_DUTY_SHARE = 0.6;

function hash32(text) {
  let hash = 2166136261;
  for (const char of String(text || "")) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// The deep-space point of one window: a negative anchorID no static scene item
// or site can carry, and a position 2-5 AU out of the sun's plane, turned by a
// stable hash of the character, serial and system.
function deepSpaceDestination({ characterID, serial, systemID }) {
  const hash = hash32(`corp-duty:${toPositiveInt(characterID)}:${Math.trunc(Number(serial) || 0)}:${toPositiveInt(systemID)}`);
  const angle = ((hash % 3600) / 3600) * Math.PI * 2;
  const radial = ONE_AU_IN_METERS * (2 + ((hash >>> 8) % 4));
  const lift = ONE_AU_IN_METERS * ((((hash >>> 16) % 21) - 10) / 10);
  return {
    systemID: toPositiveInt(systemID),
    anchorID: -((hash % 2_000_000_000) + 1),
    position: {
      x: Math.round(Math.cos(angle) * radial),
      y: Math.round(Math.sin(angle) * radial),
      z: Math.round(lift),
    },
  };
}

function createDutyFlights(deps = {}) {
  const { flights } = deps;
  // R4: clears a claim of a closed op (composition); absent = nothing is judged stale.
  const releaseStaleClaim = typeof deps.releaseStaleClaim === "function" ? deps.releaseStaleClaim : () => false;
  if (!flights || typeof flights.assign !== "function") throw new TypeError("createDutyFlights requires flights (createCorpFlights)");
  const role = String(deps.role || "");
  const defaultActivity = String(deps.activity || "");
  const kind = String(deps.kind || "corp_work");
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // fixR11: a member's own saved window end (the row's role intent); null when the owner cannot say.
  const memberWindowEndMs = typeof deps.memberWindowEndMs === "function" ? deps.memberWindowEndMs : null;

  // The mover's home route, which the corp port set's getRoute hands back to
  // the journey engine (homeAnchor needs route.kind "duty" and its stationID).
  function corpRouteOf(member, mover) {
    const stationID = toPositiveInt(mover && mover.homeStationID ? mover.homeStationID : member && member.homeStationID);
    const systemID = toPositiveInt(mover && mover.homeSystemID ? mover.homeSystemID : member && member.homeSystemID);
    return {
      routeID: `corp-duty:${toPositiveInt(member && member.characterID)}`,
      kind: "duty",
      stationID,
      systemID,
      systemIDs: [systemID],
      dutyAnchorID: stationID,
    };
  }

  // The intent the settle books: which system the window's work is in, and
  // (for information and the flight itself) the deep-space point.
  function planIntent({ member, row, systemID, activity, windowStartMs, windowEndMs, hullTypeID, mission }) {
    const workSystemID = toPositiveInt(systemID, toPositiveInt(member && member.homeSystemID));
    const serial = Math.trunc(Number(row && row.serial) || 0);
    const destination = deepSpaceDestination({ characterID: member && member.characterID, serial, systemID: workSystemID });
    // fixR6 (FINAL-87 X2; design section 3): a MISSION window is not a duty
    // flight to a deep-space point. Its first leg is the agent's STATION
    // (dock = accept); lane C's touchpoint (combatMissionFlight) drives every
    // later leg from this intent: activity "mission" + the agent's station and
    // system. The duty point it runs at is lane C's own (dutyAnchorOf).
    const agentStationID = toPositiveInt(mission && mission.agentStationID);
    const agentSystemID = toPositiveInt(mission && mission.agentSystemID);
    if (agentStationID && agentSystemID) {
      const startMs = Math.trunc(Number(windowStartMs) || 0);
      const endMs = Math.trunc(Number(windowEndMs) || 0);
      return {
        activity: "mission",
        systemID: agentSystemID,
        anchorID: agentStationID,
        agentID: toPositiveInt(mission.agentID),
        agentSystemID,
        agentStationID,
        hullTypeID: toPositiveInt(hullTypeID),
        serial,
        ownerID: `corp_work:${toPositiveInt(member && member.characterID)}`,
        windowStartMs: startMs,
        windowEndMs: endMs,
        // The run ends early enough for the pilot to fly back and dock to
        // deliver before the settle closes the window and sends it home.
        ...(endMs > startMs ? { dutyUntilMs: startMs + Math.floor((endMs - startMs) * MISSION_DUTY_SHARE) } : {}),
      };
    }
    return {
      activity: String(activity || defaultActivity),
      systemID: workSystemID,
      anchorID: destination.anchorID,
      position: destination.position,
      hullTypeID: toPositiveInt(hullTypeID),
      serial,
      ownerID: `corp_work:${toPositiveInt(member && member.characterID)}`,
      windowStartMs: Math.trunc(Number(windowStartMs) || 0),
      windowEndMs: Math.trunc(Number(windowEndMs) || 0),
    };
  }

  // Put a saved mover's role flight state back (a restart between the window
  // start and the dock home). Safe to call on every tick: it only fills what
  // the saved intent says and only when the mover has no destination.
  function restore(mover) {
    const intent = mover && mover.intent;
    if (!intent || !toPositiveInt(intent.systemID)) return false;
    if (!mover.corpRoute) {
      mover.corpRoute = {
        routeID: `corp-duty:${toPositiveInt(mover.characterID)}`,
        kind: "duty",
        stationID: toPositiveInt(mover.stationID || mover.homeStationID),
        systemID: toPositiveInt(mover.homeSystemID),
        systemIDs: [toPositiveInt(mover.homeSystemID)],
        dutyAnchorID: toPositiveInt(mover.stationID || mover.homeStationID),
      };
    }
    // A mission intent flies to a real station anchor (no deep-space point).
    if (intent.activity === "mission" && toPositiveInt(intent.agentStationID)) return true;
    if (!mover.capsuleerDestination || Number(mover.capsuleerDestination.anchorID) !== Number(intent.anchorID)) {
      mover.capsuleerDestination = {
        systemID: toPositiveInt(intent.systemID),
        anchorID: Number(intent.anchorID),
        position: intent.position,
      };
    }
    return true;
  }

  // The window start: fly to the deep-space point of the intent's system.
  // Returns { success, mover, intent } or { success: false, errorMsg } - a
  // refused assignment books the window as virtual (lane A's settle rule).
  function start({ member, row, windowStartMs, windowEndMs, systemID, activity, hullTypeID, mission, at }) {
    const characterID = toPositiveInt(member && member.characterID);
    if (!characterID) return { success: false, errorMsg: "CORP_MEMBER_UNKNOWN" };
    const intent = planIntent({ member, row, systemID, activity, windowStartMs, windowEndMs, hullTypeID, mission });
    const missionFlight = intent.activity === "mission";
    const mover = flights.ensure(member, Number(at) || now());
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    // Rally batch 2a (G11): an op-claimed flight is the op's; no new window starts on it.
    if (mover.opID) return { success: false, errorMsg: "CORP_FLIGHT_HELD_BY_OP" };
    mover.role = role;
    mover.intent = intent;
    mover.corpRoute = corpRouteOf(member, mover);
    if (!missionFlight) mover.capsuleerDestination = { systemID: intent.systemID, anchorID: intent.anchorID, position: intent.position };
    const assigned = flights.assign(characterID, {
      ownerID: intent.ownerID,
      kind: missionFlight ? "corp_mission" : kind,
      destination: { systemID: intent.systemID, anchorID: intent.anchorID },
    }, Number(at) || now());
    if (assigned && assigned.success === false) {
      if (log) log.warn?.(`[CorpDutyFlights] ${intent.ownerID} ${role}: ${assigned.errorMsg || "assignment refused"}`);
      return { success: false, errorMsg: assigned.errorMsg || "CORP_DUTY_ASSIGN_REFUSED", intent };
    }
    const saved = flights.saveFlight(characterID);
    if (saved && saved.success === false) return { success: false, errorMsg: saved.errorMsg || "CORP_DUTY_NOT_SAVED", intent };
    return { success: true, mover, intent };
  }

  // Every tick of a role flight: hold at the point for the window, then fly
  // home once (the journey engine keeps a "returned" journey until a new
  // assign, and an arrived one re-arms every 60 s).
  function onTick(mover, at) {
    if (!mover || !mover.intent) return;
    if (mover.role && mover.role !== role) return;
    // fixR6 (FINAL-87 X2): a mission flight is steered by lane C's touchpoint
    // (both handlers run on every combat tick). This one never sends it home;
    // the settle's window end does, exactly as for every other window.
    if (mover.intent.activity === "mission") return;
    // fixR11 (flight ownership sweep): a flight an op has claimed (mover.opID) is the op's: it flies to the
    // rally and holds there, and the op's release sends it back. The window's end never sends it home.
    if (mover.opID && !releaseStaleClaim(mover)) return;
    restore(mover);
    const journey = mover.missionJourney;
    if (!journey) return; // docked (returned) or lost: nothing to steer
    const windowEndMs = Number(mover.intent.windowEndMs) || 0;
    if (!windowEndMs || Number(at) < windowEndMs) return; // still its window: hold
    if (journey.status !== "arrived" || journey.pending) return; // still flying out: return on arrival
    // fixR11 (FINAL-87-R10 A): a wing's mover runs this handler with the LEAD's intent, so the lead's window end
    // is not the wing's. A multi-member mover never flies home on one member's window: that member leaves at its
    // own settle (windowEnded -> the R10 carry path hands it its own copy of the flight) and the others keep
    // flying to THEIR ends. The mover itself goes home only when its LAST member's window has ended (the
    // backstop for a settle that never came); without a way to read the members' ends it waits for the settle.
    const crew = Array.isArray(mover.members) ? mover.members.filter((entry) => entry && !entry.killed) : [];
    if (crew.length > 1) {
      if (!memberWindowEndMs) return;
      let lastEndMs = windowEndMs;
      for (const entry of crew) {
        if (Number(entry.characterID) === Number(mover.characterID)) continue;
        lastEndMs = Math.max(lastEndMs, Number(memberWindowEndMs(entry.characterID)) || 0);
      }
      if (Number(at) < lastEndMs) return;
    }
    const result = flights.returnHome(mover.characterID, mover.intent.ownerID, Number(at) || now());
    if (result && result.success === false && log) {
      log.warn?.(`[CorpDutyFlights] ${mover.flightID} return home refused: ${result.errorMsg}`);
    }
  }

  return Object.freeze({
    role,
    activity: defaultActivity,
    kind,
    planIntent,
    start,
    restore,
    onTick,
    handlers: Object.freeze({ onTick, onLoad: restore }),
    register() { return flights.registerRole(role, { onTick, onLoad: restore }); },
  });
}

module.exports = { createDutyFlights, deepSpaceDestination, ONE_AU_IN_METERS };
