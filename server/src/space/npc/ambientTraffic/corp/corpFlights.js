"use strict";

// LANE A FOUNDATION (item 87) - createCorpFlights(deps): the frozen interface lanes
// B/C/D build on. A corp member's work flight is a mover OUTSIDE `state.flights`
// (precedent: livingCapsuleerRecovery.js's `capsuleer:<id>` mover). BUILD CONDITIONS
// BC1/BC4/BC6 are carried here:
//   BC1: corp hulls never touch npcPhysicalBudget; corpHulls keeps its own counter.
//   BC4: a flight may carry several member actors (a wing): members[] with a per-member
//        tripKey/killed; storage owner = the lead's sim row; each member row gets a
//        `flight.wingLeadID`/`flightID` pointer (written by the one saveRow writer).
//   BC6: getState() returns { actors: { [actorID]: corpActorShape(member, fitted) } },
//        which the travel engine's ETA estimate reads.
//   BC3: the op claim lives on the flight (mover.opID, claimOp/clearOp); the journey
//        owner stays the member's work owner - callers pass it to divert/assign.
//
// FROZEN INTERFACE (do not change without coord C1c + a lane note):
//   createCorpFlights(deps) -> {
//     registerRole(role, { onTick?, onArrived? }),        // one role -> ordered handler list [87 integration]
//     ensure(member, at) -> mover, get(characterID) -> mover | null,
//     formWing(leadCharacterID, memberIDs, at), dissolveWing(leadCharacterID, at),
//     setMember(characterID, memberID, fields),        // per-member tripKey/killed
//     claimOp(characterID, opID), clearOp(characterID),
//     assign(characterID, request, at),                // journeys.assign (window intent)
//     divert(characterID, ownerID, destination, at),   // op rally (owner = work owner)
//     returnHome(characterID, ownerID, at),
//     dockAt(characterID, stationID, at), undock(characterID, at),   // v2, corp_work
//     tickOnce(at) -> stats, saveFlight(characterID, patch?) -> result,
//     timing(characterID), plannedTiming(characterID, destination, from?), pathTo(characterID, systemID, kind?),     // v2 public travel accessors
//     ownerOf(characterID),                            // v2 "corp_work:<characterID>"
//     leaveWing(characterID), absorb(leadFlightID, characterID), forget(characterID),   // v2 wings
//     carryFlight(fromCharacterID, toCharacterID, memberIDs, at),                      // R9w: a flight that follows
//     followBase(characterID, why, at) -> { changed } | { deferred },    // item 26b: the flight follows its member's base (lane note: additive)
//     getState() -> { actors }, list(), start(), stop(), status(), _testing
//   }
// v2 (7 Dec, lane C waits on it; additive - v1 signatures unchanged):
//   - every corp work journey is owned by "corp_work:<characterID>" (BC3: one id per
//     member; the caller's ownerID on assign/divert/returnHome no longer decides it);
//   - dockAt/undock move a corp_work mover between a station berth and space; docking
//     retires an arrived journey so the next leg can assign;
//   - flight.opID and the journey are saved in the snapshot (survive restart);
//   - onArrived fires from tickOnce on the not-arrived -> arrived transition.
// deps: { createTravel, ownerPorts, getMember, readRow, saveRow, makeMover?, identity,
//         onHullLost, getStoredHull, cleanup, cleanupEntity, profile, runtime, now, log,
//         schedulerFloorMs, limitPerSystem, onTicked, onPassEnd, passBudgetMs, perfNow }
//   onPassEnd(stats, at): once at the end of every pass (a failing one never fails the pass);
//   passBudgetMs: number or () => number, default 40 ms; 0 = unlimited. Once the ticks that drew a hull have
//   spent it in one pass, movers that have no hull yet are DEFERRED to the next pass (nothing is refused or lost;
//   the first spawn of a pass always proceeds, and a mover that already has a hull always ticks). perfNow: () => ms, injectable.

const { simNow } = require("../livingSimClock");
const { createCorpPorts } = require("./corpPorts");
const { createCorpHulls, corpMover, corpActorShape } = require("./corpHulls");
const { createCorpScheduler } = require("./corpScheduler");

function copy(value) { return value == null ? null : JSON.parse(JSON.stringify(value)); }

// RV-87 advisory (a): a refused pre-tick checkpoint must not leave the mover
// due in the past - the scheduler would re-arm at 0 ms and spin while the
// store refuses writes. Retry no sooner than the scheduler's 1 s floor.
const CHECKPOINT_RETRY_FLOOR_MS = 1000;

// 87-perf: the time one pass may spend before it stops STARTING movers that have no hull yet. A hull
// spawn is ~6 ms (BC8 n500: first pass 3158 ms for 500), so 40 ms is ~6 spawns per pass; a mass undock
// spreads over passes (re-armed at the scheduler's 250 ms floor) instead of one multi-second event-loop turn.
const DEFAULT_PASS_BUDGET_MS = 40;

// v2 (BC3): one work owner id per member; every corp work journey carries it.
const WORK_OWNER_PREFIX = "corp_work:";
function workOwnerID(characterID) { return `${WORK_OWNER_PREFIX}${Number(characterID) || 0}`; }

function flightSnapshot(mover) {
  const members = (mover.members && mover.members.length ? mover.members : [{ characterID: mover.characterID }])
    .map(entry => ({ characterID: Number(entry.characterID) || 0, tripKey: entry.tripKey || "",
      ...(entry.killed ? { killed: copy(entry.killed) } : {}) }));
  return {
    flightID: mover.flightID,
    phase: mover.phase,
    materialized: mover.materialized === true,
    entityIDs: [...(mover.entityIDs || [])],
    currentSystemID: Number(mover.currentSystemID) || 0,
    nextTransitionAtMs: Number(mover.nextTransitionAtMs) || 0,
    routeID: mover.routeID || "",
    stationID: Number(mover.stationID) || 0,
    // item 26b: the ONE base the saved position is anchored to (followBase is its only writer).
    homeStationID: Number(mover.homeStationID) || 0,
    homeSystemID: Number(mover.homeSystemID) || 0,
    intent: copy(mover.intent),
    role: mover.role || "",
    roleSequence: Number(mover.roleSequence) || 0,
    leadCharacterID: Number(mover.leadCharacterID) || mover.characterID,
    wing: members.length > 1,
    members,
    // v2: opID is written even when null so clearOp clears the saved claim too;
    // the journey rides the snapshot so a restart resumes the same stage (§10).
    opID: mover.opID == null ? null : mover.opID,
    missionJourney: copy(mover.missionJourney),
    lastMissionJourney: copy(mover.lastMissionJourney || null),
    // v2 add (lane B/C): the route and the capsuleer destination are the ANCHORS
    // the first tick after a restart resolves; without them it raises
    // JOURNEY_ANCHOR_MISSING before any role handler can re-plan.
    corpRoute: copy(mover.corpRoute || null),
    capsuleerDestination: copy(mover.capsuleerDestination || null),
  };
}

function createCorpFlights(d) {
  const flights = new Map();        // leadCharacterID -> mover
  const byMember = new Map();       // memberCharacterID -> mover
  const roles = new Map();
  const now = d.now || simNow;
  const log = d.log || null;
  const identity = d.identity || {};
  const makeMover = d.makeMover || corpMover;
  for (const name of ["createTravel", "readRow", "saveRow"]) {
    if (typeof d[name] !== "function") throw new TypeError(`createCorpFlights requires ${name}`);
  }

  const hulls = createCorpHulls({
    identity, log, now, limitPerSystem: d.limitPerSystem,
    getFlightActors: flight => actorShapes(flight),
    onHullLost: d.onHullLost, getStoredHull: d.getStoredHull || d.ownerPorts?.getStoredHull,
    getLiveEntities: d.getLiveEntities || d.ownerPorts?.getLiveEntities,
    // The native owners come from the same external port object the travel gets
    // (an injected d.cleanup wins for tests); cleanup calls cleanupEntity(itemID).
    cleanup: d.cleanup || d.ownerPorts?.cleanup,
    cleanupEntity: d.cleanupEntity || d.ownerPorts?.cleanupEntity,
    profile: d.profile,
    heldOnGrid: d.heldOnGrid,
  });

  function memberOfMover(mover, characterID) {
    return (mover.members || []).find(entry => Number(entry.characterID) === Number(characterID)) || null;
  }

  // RV-87 finding 6: journeys.timing/beginLeg ask the ETA port once per mover inside
  // one tick; getState() used to rebuild every corp actor shape on every one of those
  // calls (O(N) shapes per mover -> O(N^2) per tick at 500 movers). Cache the shape
  // list per mover and the assembled state object per tick: N estimates cost one build.
  const shapeCache = new Map();   // mover -> { key, shapes }
  let stateCache = null;          // { actors } for the current tick / membership
  function invalidateState() { stateCache = null; shapeCache.clear(); }

  function actorShapes(flight) {
    if (!flight) return [];
    const key = (flight.actorIDs || []).join(",");
    const cached = shapeCache.get(flight);
    if (cached && cached.key === key) return cached.shapes;
    const shapes = (flight.actorIDs || []).map(actorID => {
      const member = d.getMember ? d.getMember(actorID) : null;
      return corpActorShape(member || { characterID: actorID, corporationID: flight.corpID },
        identity.fittedShipOf ? identity.fittedShipOf(member) : null);
    });
    shapeCache.set(flight, { key, shapes });
    return shapes;
  }

  let travel = null;
  // RV-87 finding 1: the route the REAL journey resolves is flight.routeID (a string).
  // Index each mover under its own routeID so createCorpPorts can answer with the
  // mover's corpRoute before falling back to the composition's route book.
  const byRoute = new Map();      // routeID -> mover
  const moverRoute = new Map();   // mover -> routeID it is indexed under
  function indexRoute(mover) {
    const routeID = String((mover && mover.routeID) || "");
    const prior = moverRoute.get(mover);
    if (prior && prior !== routeID && byRoute.get(prior) === mover) byRoute.delete(prior);
    if (!routeID) { moverRoute.delete(mover); return; }
    byRoute.set(routeID, mover);
    moverRoute.set(mover, routeID);
  }
  const ports = createCorpPorts({
    ownerPorts: d.ownerPorts || {},
    getFlight: id => flights.get(Number(id)) ||
      [...flights.values()].find(mover => mover.flightID === String(id)) || null,
    getMoverByRouteID: routeID => byRoute.get(String(routeID)) || null,
    getRoute: d.getRoute,
    getFlightActors: flight => actorShapes(flight),
    identity, log,
  });

  function watchedNativeNpcService() {
    const real = () => (d.ownerPorts && d.ownerPorts.nativeNpcService) || require("../../nativeNpcService");
    return {
      spawnNativeNpcEntityInSystem(systemID, options) {
        const result = real().spawnNativeNpcEntityInSystem(systemID, options);
        if (!result || result.success !== true || !result.data || !result.data.entity) {
          hulls.spawnRefused({
            errorMsg: (result && (result.errorMsg || result.err)) || "NO_ENTITY",
            profileID: options && options.profileQuery,
            systemID,
          });
        }
        return result;
      },
    };
  }

  function buildTravel() {
    if (travel) return travel;
    const merged = { ...(d.ownerPorts || {}), ...ports, ...hulls,
      // BC6: the estimator reads actors from getState(), not from getFlightActors.
      getState: () => corpState(),
      // fixR6 (X4): the hull state's native spawn, watched: a refusal is reported
      // once per reason (hulls.spawnRefused); the answer itself is unchanged.
      nativeNpcService: watchedNativeNpcService(),
    };
    travel = d.createTravel(merged);
    return travel;
  }

  function corpState() {
    if (stateCache) return stateCache;
    const actors = {};
    for (const mover of flights.values()) {
      for (const actor of actorShapes(mover)) actors[actor.actorID] = actor;
    }
    stateCache = { actors };
    return stateCache;
  }

  function register(mover) {
    flights.set(Number(mover.leadCharacterID) || mover.characterID, mover);
    for (const entry of mover.members || [{ characterID: mover.characterID }]) {
      byMember.set(Number(entry.characterID), mover);
    }
    indexRoute(mover);
    invalidateState();
    return mover;
  }

  function ensure(member, at = now()) {
    const characterID = Number(member && member.characterID) || 0;
    if (!characterID) return null;
    if (byMember.has(characterID)) {
      followBase(characterID, "use", at);   // C3: a deferred base change completes at the next use
      return byMember.get(characterID);
    }
    let row = d.readRow(characterID);
    // BC4: a member row may point at its wing's lead; the lead's row owns the flight.
    const leadID = Number(row && row.flight && row.flight.wingLeadID) || 0;
    if (leadID && leadID !== characterID) {
      const leadRow = d.readRow(leadID);
      if (leadRow && leadRow.flight) {
        const leadMember = d.getMember ? d.getMember(leadID) : null;
        const wing = register(makeMover(leadMember || { characterID: leadID }, leadRow));
        followBase(leadID, "load", at);   // C2: a wing defers (G4) until it dissolves
        return wing;
      }
    }
    const mover = makeMover(member, row || null);
    mover.characterID = characterID;
    mover.leadCharacterID = Number(mover.leadCharacterID) || characterID;
    mover.members = mover.members && mover.members.length ? mover.members : [{ characterID, tripKey: "", killed: null }];
    mover.actorIDs = mover.members.map(entry => Number(entry.characterID));
    if (!mover.role) mover.role = (row && row.flight && row.flight.role) || member.careerRole || "";
    register(mover);
    followBase(characterID, "load", at);   // C2: the startup repair (a legacy row, a base that changed while down)
    const due = Number(mover.nextTransitionAtMs);
    if (Number.isFinite(due) && due > 0) scheduler.kick(due);
    return mover;
  }

  // ---- item 26b: the flight follows its member's base -------------------------------------------------------
  // The flight keeps ONE base (mover.homeStationID/homeSystemID; saved on the row) that the saved position is
  // anchored to. It moves ONLY here, when the member's base differs and no guard holds. A deferral writes
  // nothing; it completes at the next load/use (ensure, rally) or the next base event.
  const deferredWhy = new WeakMap();   // mover -> last deferral reason logged (one line per reason change)
  function deferBase(mover, reason, detail = "") {
    if (deferredWhy.get(mover) !== reason) {
      deferredWhy.set(mover, reason);
      log?.info?.(`[CorpFlights] ${mover.flightID} base follow deferred: ${reason}${detail}`);
    }
    return { deferred: reason };
  }

  function followBase(characterID, why = "use", at = now()) {
    const mover = get(characterID);
    if (!mover || typeof d.getMember !== "function") return { changed: false };
    const leadID = Number(mover.leadCharacterID) || mover.characterID;
    const member = d.getMember(leadID);
    const stationID = Number(member && member.homeStationID) || 0;
    const systemID = Number(member && member.homeSystemID) || 0;
    // G1: no member / not active / no base: nothing to follow.
    if (!member || member.state !== "active" || !stationID || !systemID) return { deferred: "NO_MEMBER" };
    if (Number(mover.homeStationID) === stationID && Number(mover.homeSystemID) === systemID) {
      deferredWhy.delete(mover);
      return { changed: false };
    }
    if (member.movement) return deferBase(mover, "MEMBER_TRAVELLING");                          // G2
    // "Never left": idle at its old berth (docked there, no journey, no hull). An op-held flight or a wing that never
    // left its berth follows (its claim and roster are kept); one that left (a rally, in space, docked elsewhere) waits.
    const neverLeft = !mover.missionJourney && mover.materialized !== true && mover.phase === "docked" &&
      Number(mover.currentSystemID) === Number(mover.homeSystemID) && Number(mover.stationID) === Number(mover.homeStationID);
    if (mover.opID && !neverLeft) return deferBase(mover, "OP_AWAY");                          // G3
    const crew = mover.members || [];
    if (crew.some(entry => entry && entry.killed)) return deferBase(mover, "WING");              // G4
    if (crew.length > 1) {
      const together = neverLeft && crew.every(entry => {
        const other = Number(entry.characterID) === leadID ? member : d.getMember(Number(entry.characterID));
        return other && other.state === "active" && Number(other.homeStationID) === stationID && Number(other.homeSystemID) === systemID;
      });
      if (!together) return deferBase(mover, "WING");
    }
    const at0 = Number(at) || now();
    if (mover.intent && Number(mover.intent.windowEndMs) > at0) return deferBase(mover, "LIVE_WINDOW");   // G5
    // G6: only an idle docked flight (or a journey that ARRIVED at the new base) moves; the rest is in space.
    const j = mover.missionJourney;
    const arrivedAtBase = Boolean(j && String(j.status || "") === "arrived" && mover.materialized !== true &&
      Number(j.destination && j.destination.systemID) === systemID && Number(j.destination && j.destination.anchorID) === stationID);
    if (!arrivedAtBase && (mover.materialized === true || mover.phase !== "docked" ||
        (j && String(j.status || "") !== "returned"))) {
      return deferBase(mover, "IN_SPACE");
    }
    const before = `${mover.currentSystemID}/${mover.stationID}`;
    const from = `${mover.homeSystemID}/${mover.homeStationID}`;
    mover.homeStationID = stationID;
    mover.homeSystemID = systemID;
    const berthed = mover.phase === "docked" && Number(mover.currentSystemID) === systemID && Number(mover.stationID) === stationID;
    if (!berthed) {
      mover.currentSystemID = systemID;
      mover.stationID = stationID;
    }
    if (j) {   // retire the returned/arrived journey exactly as dockAt does
      mover.lastMissionJourney = { ownerID: j.ownerID, kind: j.kind || "", status: "arrived",
        arrivedAtMs: Number(j.arrivedAtMs) || at0 };
      mover.missionJourney = null;
      mover.phase = "docked";
      mover.nextTransitionAtMs = 0;
    }
    mover.corpRoute = {   // byte-identical to playerCorpDutyFlights corpRouteOf
      routeID: `corp-duty:${Number(member.characterID) || 0}`, kind: "duty", stationID, systemID, systemIDs: [systemID], dutyAnchorID: stationID,
    };
    mover.routeID = mover.corpRoute.routeID;
    indexRoute(mover);
    invalidateState();
    deferredWhy.delete(mover);
    const saved = saveFlight(mover.characterID);
    if (saved && saved.success === false) {
      log?.warn?.(`[CorpFlights] ${mover.flightID} base follow not saved: ${saved.errorMsg}`);
    }
    log?.info?.(`[CorpFlights] corp:${leadID} base ${from}->${systemID}/${stationID} (${why}): berth ${before} -> ${mover.currentSystemID}/${mover.stationID}`);
    return { changed: true, moved: before !== `${mover.currentSystemID}/${mover.stationID}` };
  }

  function get(characterID) { return byMember.get(Number(characterID)) || null; }
  // G1 (pt1-rally): an op squad takes the member's grid hull over. The flown hull is removed (no loss: it is not
  // a death, entityIDs are cleared first so recordLosses sees nothing) and, once the squad holds the member
  // (d.heldOnGrid), canMaterialize keeps it from being drawn again. Returns true when a hull was removed.
  function takeHull(characterID) {
    const mover = get(characterID);
    if (!mover || mover.materialized !== true) return false;
    // F4: a wing mover carries several members' hulls; taking one would despawn the whole wing.
    if (Array.isArray(mover.members) && mover.members.length > 1) return false;
    return hulls.cleanup(mover) === true;
  }
  // F2 (pt1-rally round 2): the live entity id of the member's drawn hull (0 when not drawn / a wing), so the squad
  // can read its pose before it takes over.
  function hullEntityID(characterID) {
    const mover = get(characterID);
    if (!mover || mover.materialized !== true) return 0;
    if (Array.isArray(mover.members) && mover.members.length > 1) return 0;
    return Number(mover.leadEntityID) || 0;
  }
  // F2: on stand-down the squad hull leaves; the flight redraws where the squad hull was (not at its old anchor).
  function handBack(characterID, pose) {
    const mover = get(characterID);
    const j = mover && mover.missionJourney;
    if (!j || j.stage !== "holding" || !pose || !pose.position) return false;
    j.holdingOrigin = { kind: "coordinates", itemID: 0, radius: 0,
      position: { ...pose.position }, ...(pose.direction ? { direction: { ...pose.direction } } : {}) };
    return true;
  }
  function list() { return [...flights.values()]; }

  // F6 + BC4: ONE writer. Re-read each touched row and merge only this writer's fields.
  function saveFlight(characterID, patch = {}) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    const leadID = Number(mover.leadCharacterID) || mover.characterID;
    const leadRow = d.readRow(leadID);
    if (!leadRow) return { success: false, errorMsg: "CORP_SIM_ROW_UNKNOWN" };
    const snapshot = { ...flightSnapshot(mover), ...copy(patch) };
    const written = d.saveRow({ ...leadRow, flight: { ...(leadRow.flight || {}), ...snapshot } });
    if (written && written.success === false) return written;
    // BC4: member->wing pointer on every member row (its own re-read+merge).
    for (const entry of mover.members) {
      if (Number(entry.characterID) === leadID) continue;
      const row = d.readRow(Number(entry.characterID));
      if (!row) return { success: false, errorMsg: "CORP_MEMBER_ROW_UNKNOWN", characterID: entry.characterID };
      const saved = d.saveRow({ ...row, flight: { ...(row.flight || {}), flightID: mover.flightID,
        wingLeadID: leadID, role: mover.role } });
      if (saved && saved.success === false) return saved;
    }
    return { success: true };
  }

  function findByFlightID(flightID) {
    const wanted = String(flightID);
    for (const mover of flights.values()) if (String(mover.flightID) === wanted) return mover;
    return null;
  }

  function unmapMover(mover) {
    const leadID = Number(mover.leadCharacterID) || mover.characterID;
    if (flights.get(leadID) === mover) flights.delete(leadID);
    for (const [id, entry] of byMember) if (entry === mover) byMember.delete(id);
    const routeID = moverRoute.get(mover);
    if (routeID && byRoute.get(routeID) === mover) byRoute.delete(routeID);
    moverRoute.delete(mover);
    shapeCache.delete(mover);
    invalidateState();
  }

  // v2 wings: the member row's wing pointer, re-read + merged, only this writer's keys.
  function clearMemberPointer(characterID) {
    const row = d.readRow(Number(characterID));
    if (!row || !row.flight) return { success: true };
    const flight = { ...row.flight };
    delete flight.flightID;
    delete flight.wingLeadID;
    return d.saveRow({ ...row, flight });
  }

  // v2 wings (lane D2): a member leaves its wing. The LEAD of a wing with other
  // members cannot leave (dissolve/re-form instead): its row owns the flight.
  function leaveWing(characterID) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    const id = Number(characterID);
    const leadID = Number(mover.leadCharacterID) || mover.characterID;
    if (id !== leadID && !memberOfMover(mover, id)) return { success: false, errorMsg: "CORP_MEMBER_UNKNOWN" };
    if (id === leadID && (mover.members || []).length > 1) {
      return { success: false, errorMsg: "CORP_WING_LEAD_CANNOT_LEAVE" };
    }
    if ((mover.members || []).length <= 1) {
      forget(id);
      return clearMemberPointer(id);
    }
    mover.members = mover.members.filter(entry => Number(entry.characterID) !== id);
    mover.actorIDs = mover.members.map(entry => Number(entry.characterID));
    byMember.delete(id);
    invalidateState();
    const saved = saveFlight(mover.characterID);
    if (saved && saved.success === false) return saved;
    return clearMemberPointer(id);
  }

  // v2 wings (lane D2): put a member's own solo mover onto an existing flight and
  // DROP that solo mover from the maps, so it can never be ticked a second time.
  function absorb(leadFlightID, characterID) {
    const lead = findByFlightID(leadFlightID);
    if (!lead) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    const id = Number(characterID) || 0;
    if (!id) return { success: false, errorMsg: "CORP_MEMBER_UNKNOWN" };
    const current = byMember.get(id);
    if (current === lead) return { success: true };
    if (current) {
      const currentLead = Number(current.leadCharacterID) || current.characterID;
      if ((current.members || []).length > 1 || currentLead !== id) {
        return { success: false, errorMsg: "CORP_MEMBER_IN_OTHER_WING" };
      }
      // R9w: the dropped solo mover's hulls leave with it (no orphan hull that no
      // mover ticks or cleans); the member rides the wing's flight from here on.
      if (current.materialized === true) hulls.cleanup(current);
      unmapMover(current);
    }
    const row = d.readRow(id);
    const savedMember = row && row.flight ? row.flight : null;
    const prior = memberOfMover(lead, id);
    const entry = prior || { characterID: id, tripKey: (savedMember && savedMember.tripKey) || "",
      killed: (savedMember && savedMember.killed) || null };
    lead.members = [...(lead.members || []).filter(item => Number(item.characterID) !== id), entry];
    lead.actorIDs = lead.members.map(item => Number(item.characterID));
    byMember.set(id, lead);
    invalidateState();
    return saveFlight(lead.characterID);
  }

  // v2 wings (lane D2): in-memory removal only (no row write); a lead forgets the
  // whole flight, a member leaves the roster.
  function forget(characterID) {
    const mover = get(characterID);
    if (!mover) return false;
    const id = Number(characterID);
    const leadID = Number(mover.leadCharacterID) || mover.characterID;
    if (id === leadID) {
      // R9w: a forgotten flight's hulls leave with it (counter + entities).
      if (mover.materialized === true) hulls.cleanup(mover);
      unmapMover(mover);
    } else {
      mover.members = (mover.members || []).filter(entry => Number(entry.characterID) !== id);
      mover.actorIDs = mover.members.map(entry => Number(entry.characterID));
      byMember.delete(id);
      invalidateState();
    }
    return true;
  }

  function formWing(leadCharacterID, memberIDs, at = now()) {
    const mover = get(leadCharacterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    const ids = [...new Set([Number(leadCharacterID), ...(memberIDs || []).map(Number)])].filter(Boolean);
    if (ids.length < 1) return { success: false, errorMsg: "CORP_WING_EMPTY" };
    // v2: a member's own solo mover is absorbed (dropped) before the wing id
    // changes, so no stale mover is left in the maps.
    for (const id of ids) {
      if (id === Number(leadCharacterID)) continue;
      const taken = absorb(mover.flightID, id);
      if (taken && taken.success === false) return taken;
    }
    // R9w: the hull counter is keyed by flight id; a changed id re-notes it.
    const noted = mover.materialized === true;
    if (noted) hulls.release(mover);
    mover.members = ids.map(characterID => {
      const prior = memberOfMover(mover, characterID);
      return { characterID, tripKey: prior ? prior.tripKey : "", killed: prior ? prior.killed : null };
    });
    mover.actorIDs = ids;
    mover.leadCharacterID = Number(leadCharacterID);
    mover.flightID = ids.length > 1 ? `corp_wing:${leadCharacterID}` : `corp:${leadCharacterID}`;
    if (noted) hulls.note(mover);
    register(mover);
    return saveFlight(leadCharacterID, {});
  }

  function dissolveWing(leadCharacterID, at = now()) {
    const mover = get(leadCharacterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    // v2: the other members leave through leaveWing (unmapped, their pointers cleared).
    for (const entry of [...(mover.members || [])]) {
      if (Number(entry.characterID) === Number(leadCharacterID)) continue;
      leaveWing(entry.characterID);
    }
    const noted = mover.materialized === true;
    if (noted) hulls.release(mover);
    mover.members = [{ characterID: Number(leadCharacterID), tripKey: "", killed: null }];
    mover.actorIDs = [Number(leadCharacterID)];
    mover.flightID = `corp:${leadCharacterID}`;
    if (noted) hulls.note(mover);
    register(mover);
    return saveFlight(leadCharacterID, {});
  }

  // R9w (FINAL-87-R8 A + B): a member that is no longer on the wing's flight - a
  // leaver or the survivors of a lead that left - keeps flying. Its mover is a
  // COPY of the flight the wing was flying (the persisted flight snapshot: stage,
  // route, intent, journey) with the journey re-owned to the member's own work
  // owner (returnHome/divert check it), and the hulls of `memberIDs` move from
  // the source mover to it. A source that flies nothing (docked, no journey, no
  // hull) carries nothing and the member simply has no flight until its next
  // window. The target must have no mover (a left member is unmapped).
  // fixR10 (FINAL-87-R9 X): a carried member keeps its OWN intent - the window it was booked on (serial,
  // start/end, work owner) and so the day it flies home - not the lead's. The one thing it shares with the
  // flight is WHERE the hull works (design CORP-PRESENCE-DESIGN section 3 / P2: the settle books the
  // system the flight flew to): when its own intent names another system than the flight's, the system and
  // the deep-space point follow the flight. No own intent (no window start was saved) stays none: the
  // lead's window must never become the member's.
  function carriedIntent(own, flightIntent) {
    if (!own) return null;
    const next = copy(own);
    const site = Number(flightIntent && flightIntent.systemID) || 0;
    if (site && Number(next.systemID) !== site) {
      next.systemID = site;
      next.anchorID = flightIntent.anchorID;
      if (flightIntent.position !== undefined) next.position = copy(flightIntent.position);
    }
    return next;
  }

  function carryFlight(fromCharacterID, toCharacterID, memberIDs = [], at = now()) {
    const from = get(fromCharacterID);
    if (!from) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    const toID = Number(toCharacterID) || 0;
    if (!toID || toID === Number(fromCharacterID)) return { success: false, errorMsg: "CORP_MEMBER_UNKNOWN" };
    if (byMember.has(toID)) return { success: false, errorMsg: "CORP_FLIGHT_BUSY" };
    const flying = from.missionJourney || from.materialized === true ||
      (from.phase && String(from.phase) !== "docked");
    if (!flying) return { success: true, carried: false };
    // fixR10 (FINAL-87-R9 S2): the REAL member, so the carried mover keeps its corp, home station and
    // home system (a stub member left them 0: shelter choice and ports read them). The stub is only the
    // fallback of a member the store cannot name.
    const known = typeof d.getMember === "function" ? d.getMember(toID) : null;
    const to = ensure(known ? { ...known, characterID: toID, careerRole: known.careerRole || from.role }
      : { characterID: toID, careerRole: from.role }, at);
    if (!to) return { success: false, errorMsg: "CORP_MEMBER_UNKNOWN" };
    const state = flightSnapshot(from);
    const reowned = (journey) => {
      if (!journey) return null;
      const next = copy(journey);
      if (String(next.ownerID || "") === workOwnerID(from.characterID)) next.ownerID = workOwnerID(toID);
      return next;
    };
    Object.assign(to, {
      phase: state.phase,
      currentSystemID: state.currentSystemID,
      nextTransitionAtMs: state.nextTransitionAtMs,
      routeID: state.routeID,
      stationID: state.stationID || to.stationID,
      intent: carriedIntent(to.intent, state.intent),
      role: state.role || to.role,
      roleSequence: state.roleSequence,
      opID: null,
      missionJourney: reowned(state.missionJourney),
      lastMissionJourney: reowned(state.lastMissionJourney),
      corpRoute: state.corpRoute,
      capsuleerDestination: state.capsuleerDestination,
      virtualTravel: copy(from.virtualTravel || null),
      members: [{ characterID: toID, tripKey: "", killed: null }],
      actorIDs: [toID],
      leadCharacterID: toID,
      flightID: `corp:${toID}`,
    });
    // The hulls: entity i belongs to actor i (corpHulls.adopt). Without that map
    // the hull set cannot be split exactly, so the carried flight draws its own.
    const wanted = new Set([toID, ...(memberIDs || []).map(Number)]);
    const owners = Array.isArray(from.entityActorIDs) ? from.entityActorIDs : [];
    const entities = Array.isArray(from.entityIDs) ? from.entityIDs : [];
    to.materialized = false;
    to.entityIDs = [];
    to.entityActorIDs = [];
    to.leadEntityID = 0;
    if (from.materialized === true && entities.length && owners.length === entities.length) {
      hulls.release(from);
      const keepIDs = []; const keepOwners = [];
      entities.forEach((entityID, index) => {
        if (wanted.has(owners[index])) { to.entityIDs.push(entityID); to.entityActorIDs.push(owners[index]); }
        else { keepIDs.push(entityID); keepOwners.push(owners[index]); }
      });
      from.entityIDs = keepIDs;
      from.entityActorIDs = keepOwners;
      from.leadEntityID = keepIDs[0] || 0;
      from.materialized = keepIDs.length > 0;
      if (from.materialized) hulls.note(from);
      to.leadEntityID = to.entityIDs[0] || 0;
      to.materialized = to.entityIDs.length > 0;
      if (to.materialized) hulls.note(to);
    }
    register(to);
    indexRoute(to);
    if (Number(to.nextTransitionAtMs) > 0) scheduler.kick(to.nextTransitionAtMs);
    const saved = saveFlight(toID, {});
    if (saved && saved.success === false) return saved;
    return { success: true, carried: true };
  }

  function setMember(characterID, memberID, fields = {}) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    const entry = memberOfMover(mover, memberID);
    if (!entry) return { success: false, errorMsg: "CORP_MEMBER_UNKNOWN" };
    Object.assign(entry, copy(fields));
    return saveFlight(characterID, {});
  }

  function claimOp(characterID, opID) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    const wanted = Number.isFinite(Number(opID)) ? Number(opID) : String(opID);
    if (mover.opID && String(mover.opID) !== String(wanted)) return { success: false, errorMsg: "CORP_FLIGHT_IN_OTHER_OP" };
    mover.opID = wanted;
    return saveFlight(characterID, { opID: wanted });
  }

  function clearOp(characterID) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    mover.opID = null;
    return saveFlight(characterID, {});
  }

  function assign(characterID, request, at = now()) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    // RV-87 finding 1: the journey resolves its route from mover.routeID. Role windows
    // set only mover.corpRoute (playerCorpDutyFlights.js:143), so make the saved
    // routeID name the route the mover is about to fly and index it for the port.
    // indexRoute always runs: a route set on the mover after ensure() (the miner/haul
    // lanes set routeID+mover.corpRoute right before assign) is indexed here too.
    if (mover.corpRoute && mover.corpRoute.routeID && mover.routeID !== mover.corpRoute.routeID) {
      mover.routeID = mover.corpRoute.routeID;
    }
    // P5 A1: a docked flight that is NOT in its home system (an industry delivery left it elsewhere) has a home
    // route that does not contain its current system, and the journey refuses it for good (JOURNEY_HOME_NOT_ON_ROUTE).
    // The assign is planned from where the ship really is: for THIS assign only the route is [home, current] with the
    // ship's own station as its home anchor; the home route is put back right after (the journey saved its anchors).
    indexRoute(mover);
    const awayRoute = awayRouteOf(mover);
    const homeCorpRoute = mover.corpRoute;
    const homeRouteID = mover.routeID;
    if (awayRoute) {
      mover.corpRoute = awayRoute;
      mover.routeID = awayRoute.routeID;
      indexRoute(mover);
    }
    // v2 (BC3): the journey owner is the member's work owner, never the caller's id.
    const spec = request == null ? request : { ...copy(request), ownerID: workOwnerID(mover.characterID) };
    let result;
    try {
      result = buildTravel().journeys.assign(mover.flightID, spec, at);
    } finally {
      if (awayRoute) {
        mover.corpRoute = homeCorpRoute;
        mover.routeID = homeRouteID;
        indexRoute(mover);
      }
    }
    if (result && result.success !== false) { saveFlight(characterID); scheduler.kick(at); }
    return result;
  }

  // P5 A1: the temporary route of a flight with no journey that sits outside its home route. null = use the home route.
  function awayRouteOf(mover) {
    const route = mover.corpRoute;
    const currentSystemID = Number(mover.currentSystemID) || 0;
    if (!route || mover.missionJourney || !currentSystemID || !Array.isArray(route.systemIDs)) return null;
    if (route.systemIDs.includes(currentSystemID)) return null;
    const stationID = Number(mover.stationID) || 0;
    return { ...copy(route), kind: "duty", stationID, systemID: currentSystemID,
      systemIDs: [...route.systemIDs, currentSystemID], dutyAnchorID: stationID,
      endpointStationIDs: [stationID, stationID] };
  }

  function divert(characterID, ownerID, destination, at = now()) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    // v2 (BC3): ownerID is accepted for v1 compatibility; custody stays on the work owner.
    const result = buildTravel().journeys.divert(mover.flightID, workOwnerID(mover.characterID), destination, at);
    if (result && result.success !== false) { saveFlight(characterID); scheduler.kick(at); }
    return result;
  }

  function returnHome(characterID, ownerID, at = now()) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    const result = buildTravel().journeys.returnHome(mover.flightID, workOwnerID(mover.characterID), at);
    if (result && result.success !== false) { saveFlight(characterID); scheduler.kick(at); }
    return result;
  }

  function ownerOf(characterID) {
    const mover = get(characterID);
    return workOwnerID(mover ? mover.characterID : characterID);
  }

  // v2: the corp_work berth transitions. dockAt retires an ARRIVED journey (the
  // next leg then assigns normally); a journey still flying is never dropped here.
  function dockAt(characterID, stationID, at = now()) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    if (String(mover.family || "corp_work") !== "corp_work") return { success: false, errorMsg: "CORP_FLIGHT_NOT_CORP_WORK" };
    const j = mover.missionJourney;
    if (j && !["arrived", "returned"].includes(String(j.status || ""))) {
      return { success: false, errorMsg: "CORP_FLIGHT_IN_TRANSIT" };
    }
    if (mover.materialized === true) hulls.cleanup(mover);
    if (j) {
      mover.lastMissionJourney = { ownerID: j.ownerID, kind: j.kind || "", status: "arrived",
        arrivedAtMs: Number(j.arrivedAtMs) || Number(at) || 0 };
    }
    mover.missionJourney = null;
    mover.phase = "docked";
    mover.stationID = Number(stationID) || mover.stationID;
    mover.materialized = false;
    mover.entityIDs = [];
    mover.entityActorIDs = [];
    mover.nextTransitionAtMs = 0;
    return saveFlight(characterID);
  }

  function undock(characterID, at = now()) {
    const mover = get(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    if (String(mover.family || "corp_work") !== "corp_work") return { success: false, errorMsg: "CORP_FLIGHT_NOT_CORP_WORK" };
    if (mover.phase !== "docked") return { success: false, errorMsg: "CORP_FLIGHT_NOT_DOCKED" };
    if (mover.missionJourney) return { success: false, errorMsg: "CORP_FLIGHT_IN_TRANSIT" };
    mover.phase = "undocked";
    mover.nextTransitionAtMs = 0;
    return saveFlight(characterID);
  }

  // v2 public travel accessors (lanes C/D): the journey engine's own clock/route.
  function timing(characterID) {
    const mover = get(characterID);
    if (!mover) return null;
    const journeys = buildTravel().journeys;
    return typeof journeys.timing === "function" ? journeys.timing(mover) || null : null;
  }

  // G4: the planned route time for a destination, before any journey exists (books nothing). null when unroutable.
  function plannedTiming(characterID, destination, from) {
    const mover = get(characterID);
    if (!mover) return null;
    // Same routeID sync as assign (below): a mover that only has mover.corpRoute must price from that route.
    if (mover.corpRoute && mover.corpRoute.routeID && mover.routeID !== mover.corpRoute.routeID) {
      mover.routeID = mover.corpRoute.routeID;
    }
    indexRoute(mover);
    const journeys = buildTravel().journeys;
    return typeof journeys.plannedTiming === "function" ? journeys.plannedTiming(mover, destination, from) || null : null;
  }

  function pathTo(characterID, targetSystemID, kind = undefined) {
    const mover = get(characterID);
    if (!mover) return null;
    const journeys = buildTravel().journeys;
    if (typeof journeys.pathTo !== "function") return null;
    const journeyKind = kind || (mover.missionJourney && mover.missionJourney.kind);
    return journeys.pathTo(Number(mover.currentSystemID), Number(targetSystemID), mover, journeyKind);
  }

  // R9: a ticked mover must leave the pass with a wake in the future or none. The journey keeps
  // `max(now, ...)` for a materialized leg whose own deadline is already past, and its return
  // leaves the old +60 s wake on a docked mover; both left the mover due again at once, so
  // the scheduler re-ticked every flying/docked member on every pass. A mover still due at
  // or before this pass is moved one floor on while it still has a journey (the next
  // physical check); without a journey it is idle (0, like dockAt) until assign() kicks it.
  function settleWake(mover, at) {
    const due = Number(mover.nextTransitionAtMs) || 0;
    if (due <= 0 || due > at) return;
    mover.nextTransitionAtMs = mover.missionJourney ? at + CHECKPOINT_RETRY_FLOOR_MS : 0;
  }

  const perfNow = typeof d.perfNow === "function" ? d.perfNow : () => performance.now();
  function passBudget() {
    const raw = typeof d.passBudgetMs === "function" ? d.passBudgetMs() : d.passBudgetMs;
    if (raw === undefined || raw === null) return DEFAULT_PASS_BUDGET_MS;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  // Where a pass spends its time (summed over passes; read through status().passPerf). Behaviour-free.
  const passPerf = { passes: 0, due: 0, ticked: 0, deferred: 0, spawned: 0, maxDeferred: 0, maxPassMs: 0, lastPassMs: 0,
    totalMs: 0, journeyMs: 0, saveMs: 0, observerMs: 0, passEndMs: 0, spawnMs: 0 };

  function tickOnce(at = now()) {
    // RV-87 finding 6: one actor-shape rebuild per tick, shared by every ETA call.
    invalidateState();
    const stats = { due: 0, ticked: 0, saved: 0, errors: 0, deferred: 0, spawned: 0, corpHullsMaterialized: hulls.counts().total };
    const budget = passBudget();
    const passT0 = perfNow();
    let journeyMs = 0, saveMs = 0, observerMs = 0, spawnMs = 0;
    for (const mover of floodsafe()) {
      const due = Number(mover.nextTransitionAtMs) || 0;
      // v2: 0 = docked/idle (never due); the scheduler ignores it too.
      if (due <= 0 || due > at) continue;
      // 87-perf: the pass has spent its spawn time (the ms of the ticks that drew a hull) and this mover has
      // no hull yet (its tick would spawn one): leave it exactly as it is - still due, nothing saved or changed -
      // so the next pass (the scheduler's 250 ms re-arm) starts it first. A mover with a hull (flying, docking,
      // cleanup) always ticks and spends none of the budget, and the first spawn of a pass always proceeds,
      // so a lone or slow mover is never starved and hulled movers never starve the ones waiting for a hull.
      if (budget > 0 && stats.spawned >= 1 && spawnMs >= budget && mover.materialized !== true) {
        stats.deferred += 1;
        continue;
      }
      stats.due += 1;
      const moverT0 = perfNow();
      const beforeStatus = mover.missionJourney ? String(mover.missionJourney.status || "") : "";
      try {
        // F10 (design section 2): checkpoint the mover's row BEFORE the
        // journey's native side effects (spawn/adopt/cleanup), as
        // shipFetchTravel.js:72-75 does. A refused save defers the native tick
        // (the same intent retries) so a crash can never leave a native hull
        // with no mover row behind it.
        const saveT0 = perfNow();
        const checkpoint = saveFlight(mover.characterID);
        saveMs += perfNow() - saveT0;
        if (checkpoint && checkpoint.success === false) {
          stats.errors += 1;
          mover.lastError = checkpoint.errorMsg || "CORP_FLIGHT_CHECKPOINT_FAILED";
          // One warning a minute while the store refuses; the mover stays due,
          // so the next wake retries the same intent.
          if (!(at - (Number(mover.checkpointWarnedAtMs) || 0) < 60_000)) {
            mover.checkpointWarnedAtMs = at;
            log?.warn?.(`[PlayerCorpFlights] checkpoint failed for ${mover.flightID}: ${mover.lastError}; native tick deferred`);
          }
          // RV-87 advisory (a): back the wake off by the named floor. The row is
          // refusing writes, so this in-memory push is the only back-off (a save
          // would refuse too); a restart retries once at the past due time and
          // backs off again on the refusal.
          mover.nextTransitionAtMs = at + CHECKPOINT_RETRY_FLOOR_MS;
          continue;
        }
        const hadJourney = Boolean(mover.missionJourney);
        const hadHull = mover.materialized === true;
        const journeyT0 = perfNow();
        buildTravel().journeys.tick(d.runtime ? d.runtime() : null, mover, at);
        journeyMs += perfNow() - journeyT0;
        stats.ticked += 1;
        const spawnedNow = !hadHull && mover.materialized === true;
        if (spawnedNow) stats.spawned += 1;
        // R9: the journey's own arrival dock (a return or a loss ends it berthed) clears the wake like
        // dockAt does. The travel's resume() (livingMissionTravel.js:100, not our port) leaves
        // now + 1000 on the docked mover, one more wake for nothing. Role handlers below may set
        // their own (a dwell) after this.
        if (hadJourney && !mover.missionJourney && mover.phase === "docked") mover.nextTransitionAtMs = 0;
        // BC1 counter (RV-87 finding 8): note() is idempotent per flight, so the
        // counter changes exactly on a false->true materialization, never per tick.
        if (mover.materialized === true) hulls.note(mover);
        // Item 87 integration: one role may carry an ORDERED list of handlers
        // (the combat role has lane B's duty flight and lane C's mission
        // touchpoint), so every registered handler runs on each due tick. A
        // role registered once is the single-element case, unchanged.
        const registered = roles.get(mover.role);
        const handlers = Array.isArray(registered) ? registered : registered ? [registered] : [];
        for (const handler of handlers) {
          if (typeof handler.onTick === "function") handler.onTick(mover, at, { saveFlight });
        }
        // v2: onArrived fires once, on the transition; a restart of an already
        // holding journey does not fire it again.
        const afterStatus = mover.missionJourney ? String(mover.missionJourney.status || "") : "";
        if (afterStatus === "arrived" && beforeStatus !== "arrived") {
          for (const handler of handlers) {
            if (typeof handler.onArrived === "function") handler.onArrived(mover, at, { saveFlight });
          }
        }
        settleWake(mover, at);
        const writeT0 = perfNow();
        const written = saveFlight(mover.characterID);
        saveMs += perfNow() - writeT0;
        if (written && written.success !== false) stats.saved += 1;
        if (mover.lastError) stats.errors += 1;
        // fixR6 (FINAL-87 X3): the owner's observer of a tick (Local/guest
        // presence follows the flight). A failing observer never fails the tick.
        if (typeof d.onTicked === "function") {
          const observerT0 = perfNow();
          try { d.onTicked(mover, at); } catch (error) { log?.warn?.(`[PlayerCorpFlights] tick observer failed for ${mover.flightID}: ${error && error.message}`); }
          observerMs += perfNow() - observerT0;
        }
        if (spawnedNow) spawnMs += perfNow() - moverT0;
      } catch (error) {
        stats.errors += 1;
        log?.warn?.(`[PlayerCorpFlights] tick failed for ${mover.flightID}: ${error && error.message}`);
        settleWake(mover, at);   // a throwing tick leaves its old deadline: it must not stay due
      }
    }
    // One re-arm for the pass (was one kick per ticked mover: O(movers^2) scans); run() arms again.
    if (stats.due > 0) scheduler.kick();
    stats.corpHullsMaterialized = hulls.counts().total;
    // 87-perf: the owner's pass-end hook (ONE presence publish for the whole pass). Never fails the pass.
    const endT0 = perfNow();
    if (typeof d.onPassEnd === "function") {
      try { d.onPassEnd(stats, at); } catch (error) { log?.warn?.(`[PlayerCorpFlights] pass end failed: ${error && error.message}`); }
    }
    const endMs = perfNow() - endT0;
    const passMs = perfNow() - passT0;
    passPerf.passes += 1;
    passPerf.due += stats.due;
    passPerf.ticked += stats.ticked;
    passPerf.deferred += stats.deferred;
    passPerf.spawned += stats.spawned;
    if (stats.deferred > passPerf.maxDeferred) passPerf.maxDeferred = stats.deferred;
    passPerf.lastPassMs = passMs;
    passPerf.totalMs += passMs;
    if (passMs > passPerf.maxPassMs) passPerf.maxPassMs = passMs;
    passPerf.journeyMs += journeyMs;
    passPerf.saveMs += saveMs;
    passPerf.observerMs += observerMs;
    passPerf.passEndMs += endMs;
    passPerf.spawnMs += spawnMs;
    return stats;
  }

  function floodsafe() { return flights.values(); }

  const scheduler = createCorpScheduler({ flights: () => flights, now, tick: tickOnce, floorMs: d.schedulerFloorMs, log });

  return {
    // Item 87 integration: a second registration on the same role APPENDS
    // (ordered list) instead of replacing the first. The combat role needs
    // lane B's duty flight and lane C's mission touchpoint together; tickOnce
    // runs the list in registration order.
    registerRole(role, handlers = {}) {
      const key = String(role);
      const registered = roles.get(key);
      const list = Array.isArray(registered) ? registered : registered ? [registered] : [];
      list.push(handlers);
      roles.set(key, list);
      return list;
    },
    roles: () => [...roles.keys()],
    ensure, get, list, formWing, dissolveWing, leaveWing, absorb, forget, carryFlight, setMember, claimOp, clearOp, followBase,
    assign, divert, returnHome, dockAt, undock, timing, plannedTiming, pathTo, ownerOf, takeHull, hullEntityID, handBack,
    tickOnce, saveFlight, getState: corpState,
    start: () => scheduler.start(), stop: () => scheduler.stop(),
    status: () => ({
      ...scheduler.state(),
      passPerf: { ...passPerf },
      docked: [...flights.values()].filter(mover => mover.phase === "docked").length,
      materialized: [...flights.values()].filter(mover => mover.materialized === true).length,
      corpHulls: hulls.counts(),
    }),
    _testing: { scheduler, travel: () => buildTravel(), ports, hulls, flights, byMember },
  };
}

module.exports = { createCorpFlights, flightSnapshot };
