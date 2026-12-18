"use strict";

// LANE A FOUNDATION (item 87) - corp hull identity, the corp hull port set, and the
// corp hull counter. BUILD CONDITIONS BC1, BC4 and BC6 are binding here.
//
// BC1: corp hulls NEVER call npcPhysicalBudget.reserve (the patched stock seam stays
// untouched). The corp keeps its OWN counter corpHullsMaterialized per system (also in
// status/Monitor) plus a rate-limited log above the ordinary per-system review limit.
// BC4: a flight may carry several member actors (a wing): members[] with per-member
// tripKey/killed; one storage owner (the lead's sim row) and a member->wing pointer on
// each member row (corpFlights.js writes it).
// BC6: corpState() builds the getState() shape the travel engine's estimate reads:
// { actors: { [actorID]: <C2 actor + fitted ship/profile fields> } }.
//
// FROZEN SHAPES (lanes B/C/D):
//   corpActorShape(member, fitted?) -> { actorID, characterID, factionID:0, corporationID,
//     allianceID, pilot:{characterID,allianceID}, profileID, shipTypeID, modules, skills }
//   corpMover(member, row) -> { flightID (corp:<char> solo | corp_wing:<lead>), members[],
//     actorIDs, leadCharacterID, opID, intent, ... } (the recovery mover fields)
//   createCorpHulls({ identity, onHullLost, log, now, limitPerSystem })
//     -> { canMaterialize, adopt, cleanup, cleanupEntity, recordLosses, getStoredHull,
//          profile, note, release, counts, statusLine, transferShape }

const { simNow } = require("../livingSimClock");
const ORDINARY_PER_SYSTEM = 128;   // the LU review limit, for the log only (never enforced on corp)
const OVER_LOG_MS = 60_000;

function corpActorShape(member, fitted = null) {
  const characterID = Number(member && member.characterID) || 0;
  const fit = fitted || {};
  return {
    actorID: characterID,
    characterID,
    factionID: 0,                                   // C2: never an LU faction
    corporationID: Number(member && member.corporationID) || 0,
    allianceID: Number(member && member.allianceID) || 0,
    pilot: { characterID, allianceID: Number(member && member.allianceID) || 0 },
    profileID: `player_corp_member_${characterID}`,
    // BC6: the fitted ship fields fittedShipProfile.resolveActorFittedProfile reads.
    shipTypeID: Number(fit.shipTypeID || (member && member.hullTypeID)) || 0,
    modules: Array.isArray(fit.modules) ? fit.modules : [],
    skills: fit.skills || null,
    npcProfile: fit.npcProfile || null,
  };
}

function memberOf(row, characterID) {
  const members = (row && row.flight && Array.isArray(row.flight.members)) ? row.flight.members : null;
  return members ? members.find(entry => Number(entry && entry.characterID) === Number(characterID)) || null : null;
}

function positive(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Item 26b (source fix): the ONE base the flight lives at. It rides the row (flight.homeStationID/homeSystemID).
// A row from before that (dev rows) has none: the base is read from the evidence the row carries - (a) a duty
// corpRoute, (b) the member's base when the saved position is in its system, (c) the berth. Never the station of a
// non-duty route (a haul's pickup). No flight row at all (a hire): the member's base.
function flightBase(member, flight) {
  const savedStation = positive(flight.homeStationID), savedSystem = positive(flight.homeSystemID);
  if (savedStation && savedSystem) return { stationID: savedStation, systemID: savedSystem };
  const memberBase = { stationID: positive(member && member.homeStationID), systemID: positive(member && member.homeSystemID) };
  const route = flight.corpRoute;
  const position = positive(flight.currentSystemID);
  // (a) a saved duty route is evidence only when it holds the saved position (a refused duty.start can leave the NEW
  // base's route on a flight still berthed at the old one: that route is not the base).
  if (route && route.kind === "duty" && positive(route.stationID) && positive(route.systemID) &&
      (!position || (Array.isArray(route.systemIDs) && route.systemIDs.some(id => Number(id) === position)))) {
    return { stationID: positive(route.stationID), systemID: positive(route.systemID) };
  }
  if (!position || position === memberBase.systemID) return memberBase;
  return { stationID: positive(flight.stationID) || memberBase.stationID, systemID: position };
}

// A legacy row (no saved base) whose route does not hold the berth: realign it to the duty route of the flight base, so a
// deferred row can still be released (assign validates the berth against the route). A row with a saved base is untouched.
function legacyRoute(flight, base, leadCharacterID) {
  const route = flight.corpRoute ? JSON.parse(JSON.stringify(flight.corpRoute)) : null;
  if (!route || (positive(flight.homeStationID) && positive(flight.homeSystemID))) return route;
  const position = positive(flight.currentSystemID);
  if (!position || !base.systemID || !base.stationID) return route;
  if (Array.isArray(route.systemIDs) && route.systemIDs.some(id => Number(id) === position)) return route;
  return { routeID: `corp-duty:${Number(leadCharacterID) || 0}`, kind: "duty", stationID: base.stationID, systemID: base.systemID,
    systemIDs: [base.systemID], dutyAnchorID: base.stationID };
}

function corpMover(member, row) {
  const characterID = Number(member && member.characterID) || 0;
  const flight = (row && row.flight) || {};
  const base = flightBase(member, flight);
  const saved = Array.isArray(flight.members) && flight.members.length
    ? flight.members.map(entry => ({ characterID: Number(entry.characterID) || 0,
        tripKey: entry.tripKey || "", killed: entry.killed || null }))
    : [{ characterID, tripKey: flight.tripKey || "", killed: flight.killed || null }];
  const leadCharacterID = Number(flight.leadCharacterID) || (saved[0] && saved[0].characterID) || characterID;
  const corpRoute = legacyRoute(flight, base, leadCharacterID);
  return {
    flightID: saved.length > 1 || flight.wing === true ? `corp_wing:${leadCharacterID}` : `corp:${characterID}`,
    corpID: Number(member && member.corporationID) || 0,
    characterID,
    leadCharacterID,
    members: saved,
    actorIDs: saved.map(entry => entry.characterID),
    family: "corp_work",
    phase: flight.phase || "docked",
    materialized: false,
    entityIDs: [],
    currentSystemID: Number(flight.currentSystemID || member.homeSystemID) || 0,
    nextTransitionAtMs: Number(flight.nextTransitionAtMs) || 0,
    routeID: (corpRoute && corpRoute.routeID !== (flight.corpRoute && flight.corpRoute.routeID) ? corpRoute.routeID : flight.routeID) || "",
    stationID: Number(flight.stationID || member.homeStationID) || 0,
    homeSystemID: base.systemID,
    homeStationID: base.stationID,
    intent: flight.intent ? JSON.parse(JSON.stringify(flight.intent)) : null,
    role: flight.role || member.careerRole || "",
    roleSequence: Number(flight.roleSequence) || 0,
    opID: flight.opID == null ? null : flight.opID, // BC3: the op claim lives here
    tripKey: flight.tripKey || "",
    // v2: the journey (and the last one) ride the row so a restart resumes the
    // same stage (§10) instead of dropping a working member to docked. The route
    // and capsuleer destination are the anchors the first tick resolves.
    missionJourney: flight.missionJourney ? JSON.parse(JSON.stringify(flight.missionJourney)) : null,
    lastMissionJourney: flight.lastMissionJourney ? JSON.parse(JSON.stringify(flight.lastMissionJourney)) : null,
    corpRoute,
    capsuleerDestination: flight.capsuleerDestination ? JSON.parse(JSON.stringify(flight.capsuleerDestination)) : null,
  };
}

function createCorpHulls(d) {
  const identity = d.identity || {};
  const log = d.log || null;
  const now = d.now || simNow;
  const limitPerSystem = Number(d.limitPerSystem) || ORDINARY_PER_SYSTEM;
  const materialized = new Map();   // systemID -> hull count (BC1 own counter, never a refusal)
  const overLoggedAtMs = new Map();
  const notedHulls = new Map();     // flightID -> { systemID, hulls } this materialization added

  // fixR6 (FINAL-87 X4): the stock hull state returns false SILENTLY when the
  // native spawn is refused (NPC_PROFILE_NOT_FOUND ...), and the next leg tries
  // again: no hull and no log line. The spawn wrapper (corpFlights) reports each
  // refusal here: ONE warning per distinct reason, every refusal counted.
  const refusedReasons = new Set();
  let refusedTotal = 0;
  function spawnRefused({ errorMsg = "", profileID = "", systemID = 0 } = {}) {
    refusedTotal += 1;
    const reason = String(errorMsg || "UNKNOWN");
    if (refusedReasons.has(reason)) return refusedTotal;
    refusedReasons.add(reason);
    log?.warn?.(`[PlayerCorpFlights] corp hull spawn refused: ${reason} (profile ${profileID || "?"}, system ${Number(systemID) || 0}); ` +
      "the member flies virtual; logged once per reason, counted in the status line");
    return refusedTotal;
  }

  function counts() {
    const bySystem = {};
    let total = 0;
    for (const [systemID, count] of materialized) { bySystem[systemID] = count; total += count; }
    return { bySystem, total };
  }

  // RV-87 finding 8: one contribution per materialization. A due tick while the
  // flight stays materialized must not count the same hull set again; cleanup
  // releases exactly the contribution this flight added.
  function note(flight) {
    const flightID = String((flight && flight.flightID) || "");
    if (flightID && notedHulls.has(flightID)) return counts().total;
    const systemID = Number(flight && flight.currentSystemID) || 0;
    // R9w: the hulls this flight really holds (a wing that handed a member its own
    // hull holds fewer entities than it has seats); falls back to the seat count.
    const hulls = (flight && Array.isArray(flight.entityIDs) && flight.entityIDs.length)
      || (flight && flight.actorIDs ? flight.actorIDs.length : 0) || 1;
    const count = (materialized.get(systemID) || 0) + hulls;
    materialized.set(systemID, count);
    if (flightID) notedHulls.set(flightID, { systemID, hulls });
    if (count > limitPerSystem) {
      const at = now();
      if (at - (overLoggedAtMs.get(systemID) || 0) >= OVER_LOG_MS) {
        overLoggedAtMs.set(systemID, at);
        log?.warn?.(`[PlayerCorpFlights] over physical review limit: ${count} corp hulls in system ${systemID} (own counter, no cap)`);
      }
    }
    return count;
  }

  function release(flight) {
    const flightID = String((flight && flight.flightID) || "");
    const entry = flightID ? notedHulls.get(flightID) : null;
    if (!entry) return;
    notedHulls.delete(flightID);
    const count = Math.max(0, (materialized.get(entry.systemID) || 0) - entry.hulls);
    if (count > 0) materialized.set(entry.systemID, count); else materialized.delete(entry.systemID);
  }

  // The REAL hull state calls canMaterialize(flight, options) and refuses the
  // spawn on a falsy answer (livingMissionHullState.js:81). BC1: no
  // npcPhysicalBudget.reserve, no refusal, no hidden cap (owner Q3) - the
  // engine's own spawn budget is the only pacing.
  // G1 (pt1-rally): ONE hull per pilot at an op grid. While an op squad holds a member on grid (d.heldOnGrid),
  // the flown hull is not drawn again: the squad hull IS the pilot's ship there. The flight keeps flying; it just
  // stays undrawn until the squad lets the member go.
  function canMaterialize(flight, options = {}) {
    if (typeof d.heldOnGrid !== "function" || !flight) return true;
    const ids = Array.isArray(flight.members) && flight.members.length
      ? flight.members.map(entry => entry && entry.characterID) : [flight.leadCharacterID || flight.characterID];
    try { return !ids.some(id => Number(id) > 0 && d.heldOnGrid(Number(id)) === true); } catch (_) { return true; }
  }

  // The REAL hull state calls adopt(scene, flight, spawnResult, options)
  // (livingMissionHullState.js:135). Set entityIDs/leadEntityID/materialized
  // exactly like adoptSpawnedFlight (livingUniverseRuntime.js:9185-9190), minus
  // every LU stamp: no livingUniverseFlightID/ActorID, no capsuleer token, no
  // nativeOwners/capsuleerOutcomes. A second adopt of a materialized mover is
  // refused, so a repeated spawn attempt cannot leave a duplicate hull set.
  function adopt(scene, flight, spawnResult, options = {}) {
    if (!flight) return false;
    if (flight.materialized === true) return false;
    const spawned = spawnResult && spawnResult.data && Array.isArray(spawnResult.data.spawned)
      ? spawnResult.data.spawned
      : [];
    const entities = spawned.map(entry => entry && entry.entity).filter(Boolean);
    // BC4: one hull per actor; the spawn's own list and the flight's actors agree.
    const actors = Array.isArray(options.actors) ? options.actors
      : (d.getFlightActors ? d.getFlightActors(flight) : []);
    if (!entities.length || entities.length !== actors.length) return false;
    for (let index = 0; index < entities.length; index += 1) {
      const entity = entities[index];
      const actor = actors[index] || {};
      const characterID = Number(actor.pilot && actor.pilot.characterID) || Number(actor.characterID) || 0;
      // 87 design §2: memberHullIdentity minus the LU stamp - the member owns the
      // hull, corp/alliance show, no faction, no bounty, name through the pilot.
      if (characterID) entity.ownerID = characterID;
      if (actor.corporationID) entity.corporationID = Number(actor.corporationID) || entity.corporationID;
      if (actor.pilot && actor.pilot.allianceID) entity.allianceID = Number(actor.pilot.allianceID) || entity.allianceID;
      entity.warFactionIDOverride = 0;
      entity.bountyOverride = 0;
      if (characterID) entity.npcPilotCharacterID = characterID;
      if (flight.role) entity.npcRole = String(flight.role);
      // F1/F2: never an LU flight/actor identity or a capsuleer reservation.
      delete entity.livingUniverseFlightID;
      delete entity.livingUniverseActorID;
      delete entity.capsuleerIssueToken;
    }
    flight.entityIDs = entities.map(entity => entity.itemID);
    // R9w: entity i belongs to actor i - kept beside the ids so a wing that hands
    // a member (or the survivors) its own flight can split the hull set exactly.
    flight.entityActorIDs = entities.map((entity, index) => {
      const actor = actors[index] || {};
      return Number(actor.pilot && actor.pilot.characterID) || Number(actor.characterID) || 0;
    });
    flight.leadEntityID = flight.entityIDs[0] || 0;
    flight.materialized = true;
    flight.virtualTravel = null;
    note(flight);   // the false -> true transition is the ONLY note (finding 8)
    return true;
  }

  // The journey calls cleanup(flight) with ONE argument (livingMissionJourney.js:319
  // etc.). Remove exactly this mover's hulls through the runtime's own
  // cleanupEntity(itemID) (livingMissionHullState.js:114) and release its counter.
  function cleanup(flight) {
    if (!flight) return false;
    const entityIDs = Array.isArray(flight.entityIDs) ? [...flight.entityIDs] : [];
    for (const entityID of entityIDs) {
      if (d.cleanupEntity) d.cleanupEntity(entityID);
    }
    release(flight);
    flight.materialized = false;
    flight.entityIDs = [];
    flight.entityActorIDs = [];
    flight.leadEntityID = 0;
    flight.virtualTravel = null;
    return true;
  }

  // The hull state calls cleanupEntity(entry.entity.itemID) with ONE argument
  // (livingMissionHullState.js:114,121,131,136).
  function cleanupEntity(entityID) {
    if (!d.cleanupEntity || !entityID) return undefined;
    return d.cleanupEntity(entityID);
  }

  // The journey calls this on EVERY tick of a drawn flight, so it reports only a hull that is really gone:
  // its entity is neither live in the scene nor a stored (surviving) hull - the same test as the LU
  // handleLoss. Each lost hull is reported ONCE. Without a live-entity port nothing can be proven lost, so
  // nothing is reported (a false kill books a loss the member never had).
  // Keyed by the ENTITY id only: native entity ids are monotonic per process (never reused), and a wing's
  // dissolveWing/carryFlight changes the flightID while the dead hull stays in entityIDs - a flightID in the key
  // reported the same dead hull a second time under its new flight id.
  const reportedLost = new Set();   // entityID
  function recordLosses(runtime, flight, at) {
    const hullIDs = (flight && Array.isArray(flight.entityIDs)) ? flight.entityIDs : [];
    if (!hullIDs.length || typeof d.getLiveEntities !== "function") return { booked: 0, ledger: "73c" };
    // X2: a flight whose system scene is gone (empty-scene disposal dematerializes the hulls without a death) proves
    // nothing: report nothing; the journey's own unobserved cleanup follows. Only judged when the runtime has a scene map.
    if (runtime && runtime.scenes instanceof Map && !runtime.scenes.get(Number(flight.currentSystemID) || 0)) {
      return { booked: 0, ledger: "73c" };
    }
    const live = new Set((d.getLiveEntities(runtime, flight) || []).map(entity => entity.itemID));
    const actorOf = index => (flight.entityActorIDs && flight.entityActorIDs[index]) ||
      (flight.actorIDs && (flight.actorIDs[index] || flight.actorIDs[0])) || 0;
    let booked = 0;
    hullIDs.forEach((entityID, index) => {
      if (live.has(entityID)) return;
      if (d.getStoredHull && d.getStoredHull(entityID, flight)) return;
      if (reportedLost.has(entityID)) return;
      reportedLost.add(entityID);
      booked += 1;
      d.onHullLost?.(flight, actorOf(index), at);
    });
    return { booked, ledger: "73c" };
  }

  // Lane A wiring uses this shape for the runtime's transferHull minus the LU stamp.
  function transferShape(flight, actorID) {
    return { flightID: flight && flight.flightID, actorID: Number(actorID) || 0,
      leadCharacterID: Number(flight && flight.leadCharacterID) || 0, opID: (flight && flight.opID) || null };
  }

  return {
    canMaterialize, adopt, cleanup, cleanupEntity, recordLosses,
    getStoredHull: d.getStoredHull || (() => null),
    profile: d.profile || (flight => (identity.profileOf ? identity.profileOf(flight) : null)),
    note, release, counts, transferShape, spawnRefused, refusedCount: () => refusedTotal,
    statusLine: () => { const c = counts(); return `corpHullsMaterialized=${c.total} systems=${Object.keys(c.bySystem).length} spawnRefused=${refusedTotal}`; },
  };
}

module.exports = { corpActorShape, corpMover, memberOf, createCorpHulls, ORDINARY_PER_SYSTEM };
