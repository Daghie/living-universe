"use strict";

const { RUN_WITHOUT_RETURNING_FIRE } = require("../npcEngagementPolicy");
// Shared by the producer and the combat start check; importing it creates no relay or runtime.
const HOME_REPORT_WORKER_ROLES = new Set([...RUN_WITHOUT_RETURNING_FIRE, "industrial"]);
const PIRATE_FACTIONS = new Set(Object.values(require("./livingLowsecCorridors").PIRATE_FACTION_IDS));
const FACTION_LIMIT = 32, FACTION_LIFE_MS = 60_000, FACTION_DEDUPE_MS = 10_000;
let activeRelay = null;
const { simNow, getDefaultLivingSimClock } = require("./livingSimClock");
const worldNow = simNow;

function homeReportExempt(flight, entity = null, controller = null, escaping = false) {
  return HOME_REPORT_WORKER_ROLES.has(String(entity?.npcRole || "")) ||
    Boolean(flight?.pirateMiningEscort || flight?.pirateEscort || flight?.isEscortFlight ||
      String(flight?.missionJourney?.ownerID || "").startsWith("protection:call:") ||
      flight?.manualOrder || controller?.manualOrder || entity?.combatEscape || entity?.c1Leaving || escaping);
}

// b22 B2 / #392 (home-police): a police wing of a pirate faction, in that faction's own home (lowsec corridor or own null home
// systems, the same geography as permitsHunt). Escort-on-duty, help-call and manual-order wings and every other family
// (convoy, escort, worker, empire police) are not home police. Pure read; the corridor sets are built once per authority.
const policeHomeSets = new WeakMap();
function homePoliceFlight(flight, systemID, world = null) {
  if (flight?.family !== "police") return false;
  const factionID = Number(flight.homeFactionID) || 0;
  if (!PIRATE_FACTIONS.has(factionID) || homeReportExempt(flight)) return false;
  const authority = require("./livingLowsecCorridors").forWorld(world || require("../../worldData"));
  const id = Number(systemID);
  if (authority.corridorsFor(id).some(c => Number(c.pirateFactionID) === factionID)) return true;
  if (!policeHomeSets.has(authority)) policeHomeSets.set(authority, new Map(authority.corridors
    .map(c => [Number(c.pirateFactionID), new Set(c.homeSystemIDs)])));
  return policeHomeSets.get(authority).get(factionID)?.has(id) === true;
}

function liveObserver(flight, report) {
  const scene = require("../../runtime").scenes.get(report.systemID);
  return { entity: scene?.getEntityByID(report.observerID),
    controller: require("../npcRegistry").getControllerByEntityID(report.observerID),
    escaping: require("./livingUniverseRuntime").getDefaultLivingUniverseRuntime({ create: false })
      ?.fighterEscape.active(flight.flightID) === true };
}

// Radio carries observations across physical/virtual flights. It does not run
// sensors for an absent ship or consult a prey actor's location.
function createHunterReportRelay(options = {}) {
  let nextAtMs = 0;
  let cursor = 0;
  let previousState = null;
  const corporations = new Map();
  const alliances = new Map();
  // One bounded memory store per pirate faction, including rejected contacts for dedupe-before-standing.
  const factions = new Map();
  let factionReader = null;
  const factionOf = flight => options.factionOf ? options.factionOf(previousState, flight) : factionReader.faction(flight);
  const permits = options.permits || ((flight, id) => require("./livingLowsecDeployments")
    .permitsHunt(flight, id, require("../../worldData"), true));
  const policeHome = options.policeHome || ((flight, id) => homePoliceFlight(flight, id));
  const rawStanding = options.rawStanding || ((characterID, factionID) =>
    require("../../../services/character/standingRuntime").getCharacterRawStanding(characterID, factionID));
  // Dedupe is a real-time budget shared by scene sensing and world relay; use the clock's real source.
  const decisionClock = options.decisionClock || (() => getDefaultLivingSimClock().realNow());
  const character = options.character || (id => require("../../../services/character/characterState").getCharacterRecord(id));
  const observer = options.observer || liveObserver;
  const liveLease = (at, now) => at !== undefined && now >= at && now - at < FACTION_DEDUPE_MS;
  function trimFaction(index, now, decisionNow) {
    for (const [key, slot] of index) {
      if (slot.report?.expiresAtMs <= now) slot.report = null;
      // Report expiry cannot shorten either the later report check or its shared standing lease.
      if (!slot.report && !liveLease(slot.checkedAtMs, decisionNow) && !liveLease(slot.standingAtMs, decisionNow)) index.delete(key);
    }
  }
  function reserve(factionID, characterID, systemID, now) {
    if (!PIRATE_FACTIONS.has(factionID) || !(characterID > 0) || !(systemID > 0)) return null;
    let index = factions.get(factionID);
    if (!index) { index = new Map(); factions.set(factionID, index); }
    const key = Number(characterID) + ":" + Number(systemID);
    if (index.has(key)) return index.get(key);
    if (index.size >= FACTION_LIMIT) {
      let victim = null, oldest = Infinity;
      for (const [id, slot] of index) if (!liveLease(slot.checkedAtMs, now) && !liveLease(slot.standingAtMs, now)) {
        const at = Math.max(slot.checkedAtMs ?? -Infinity, slot.standingAtMs ?? -Infinity);
        if (at < oldest) { victim = id; oldest = at; }
      }
      if (victim === null) return null;
      index.delete(victim);
    }
    const slot = { report: null };
    index.set(key, slot);
    return slot;
  }
  function rawHomePlayerStanding(characterID, factionID, systemID, now = decisionClock()) {
    const slot = reserve(factionID, characterID, systemID, now);
    if (!slot) return NaN; // Full live leases grant no sensing exception; never evict one early.
    if (liveLease(slot.standingAtMs, now)) return slot.standing;
    slot.standingAtMs = now;
    slot.standing = Number(rawStanding(characterID, factionID));
    return slot.standing;
  }
  function retainFaction(state, flight, report, now) {
    if (!report || report.source === "local" || report.expiresAtMs <= now || report.observedAtMs > now ||
        !(Number(report.targetCharacterID) > 0) || report.targetActorID || report.targetFlightID ||
        report.targetNpcCorporationID || report.observerFlightID !== flight.flightID ||
        !flight.actorIDs?.length) return;
    // A home-police wing (b22 B2) files its own sightings too; every raider guard below is unchanged.
    const police = flight.family === "police";
    if (!police && (flight.family !== "pirate" ||
        !flight.actorIDs.every(id => state.actors?.[id]?.role === "highsec_pirate"))) return;
    const factionID = factionOf(flight);
    if (!PIRATE_FACTIONS.has(factionID) || !(police ? policeHome(flight, report.systemID) : permits(flight, report.systemID))) return;
    const status = observer(flight, report);
    if (homeReportExempt(flight, status.entity, status.controller, status.escaping)) return;
    const decisionNow = decisionClock();
    const slot = reserve(factionID, report.targetCharacterID, report.systemID, decisionNow);
    if (!slot || liveLease(slot.checkedAtMs, decisionNow) || !newer(report, slot.report)) return;
    // A sensor's standing lease must not defer the first genuine report. Report checks have their own stamp.
    slot.checkedAtMs = decisionNow;
    slot.report = null;
    const target = character(report.targetCharacterID);
    const actor = state.actors?.[flight.actorIDs[0]];
    const corporationID = Number(actor?.pilot?.corporationID || actor?.corporationID) || 0;
    const allianceID = Number(actor?.pilot?.allianceID || actor?.allianceID) || 0;
    if ((corporationID > 0 && corporationID === Number(target?.corporationID)) ||
        (allianceID > 0 && allianceID === Number(target?.allianceID)) ||
        !(rawHomePlayerStanding(report.targetCharacterID, factionID, report.systemID, decisionNow) <= 0)) return;
    slot.report = { ...copy(report), expiresAtMs: Math.min(report.expiresAtMs, report.observedAtMs + FACTION_LIFE_MS) };
  }
  function readFactionReports(flight, now = worldNow()) {
    if (!previousState || previousState.flights?.[flight?.flightID] !== flight) return [];
    const index = factions.get(factionOf(flight));
    return index ? [...index.values()].filter(slot => slot.report?.expiresAtMs > now).map(slot => copy(slot.report)) : [];
  }
  function readFactionSnapshot(now, includeHunts) {
    // One GET-time pass shared by the unchanged six-field sighting API and
    // Monitor's additive snapshot. No cache, tick work or live references.
    const started = new Set();
    const hunts = [];
    let huntCount = 0;
    for (const flight of Object.values(previousState?.flights || {})) {
      const hunt = flight.pirateHunt;
      if (!hunt || hunt.phase === "returning") continue;
      const factionID = factionOf(flight);
      started.add(factionID + ":" + hunt.report.targetCharacterID + ":" + hunt.report.systemID);
      if (!includeHunts || !PIRATE_FACTIONS.has(factionID)) continue;
      huntCount++;
      if (hunts.length >= 32) continue;
      const memberIDs = [...new Set([flight.flightID, ...(Array.isArray(hunt.supportIDs) ? hunt.supportIDs : [])])];
      const members = memberIDs.slice(0, 11).map(flightID => {
        // An extra scout may have a different target from the leader/combat.
        const report = hunt.scoutTargets?.[flightID] || hunt.report;
        const characterID = Number(report.targetCharacterID) || 0;
        const actorID = String(report.targetActorID || "");
        const targetFlightID = String(report.targetFlightID || "");
        return { flightID: String(flightID), target: {
          kind: characterID > 0 && !actorID && !targetFlightID && !report.targetNpcCorporationID ? "player" : "npc",
          characterID, actorID, flightID: targetFlightID, targetID: String(report.targetID || ""),
          systemID: Number(report.systemID) || 0,
        } };
      });
      hunts.push({ huntID: String(hunt.id || ""), leaderFlightID: String(flight.flightID), factionID,
        phase: String(hunt.phase || ""), startedAtMs: Number(hunt.startedAtMs) || 0,
        changedAtMs: Number(hunt.changedAtMs) || 0, untilMs: Number(hunt.untilMs) || 0,
        memberCount: memberIDs.length, omittedMembers: memberIDs.length - members.length, members });
    }
    const rows = [];
    for (const [factionID, index] of factions) for (const { report } of index.values()) {
      if (!report || report.expiresAtMs <= now) continue;
      rows.push({ factionID, characterID: report.targetCharacterID, systemID: report.systemID,
        sightedAtMs: report.observedAtMs, reporterFlightID: report.observerFlightID,
        huntStarted: started.has(factionID + ":" + report.targetCharacterID + ":" + report.systemID) });
    }
    return { available: true, sightings: rows, hunts, huntCount, omittedHunts: huntCount - hunts.length };
  }
  function readFactionSightings(now = worldNow()) { return readFactionSnapshot(now, false).sightings; }
  function readFactionHelpActivity(now = worldNow()) { return readFactionSnapshot(now, true); }
  const copy = value => JSON.parse(JSON.stringify(value));
  const newer = (report, old) => !old || report.observedAtMs > old.observedAtMs ||
    (report.observedAtMs === old.observedAtMs && report.source === "gate" && old.source !== "gate");
  function retain(index, id, report) {
    if (id > 0 && newer(report, index.get(id))) {
      index.set(id, copy(report));
    }
  }
  function relay(state, now, markDirty, deliver = () => {}) {
    if (state !== previousState) {
      previousState = state;
      nextAtMs = 0;
      cursor = 0;
      corporations.clear();
      alliances.clear();
      factions.clear();
      activeRelay = relay;
    }
    if (now < nextAtMs) return;
    nextAtMs = now + 2_000;
    for (const index of [corporations, alliances]) {
      for (const [id, report] of index) if (report.expiresAtMs <= now) index.delete(id);
    }
    factionReader = options.factionOf ? null : require("./livingConflictFactions").createFactionReader(state);
    for (const index of factions.values()) trimFaction(index, now, decisionClock());
    const flights = Object.values(state.flights || {});
    for (let count = 0; count < Math.min(128, flights.length); count++) {
      const flight = flights[cursor++ % flights.length];
      const report = flight.huntReport;
      retainFaction(state, flight, report, now);
      if (report && report.expiresAtMs > now) {
        retain(corporations, report.observerCorporationID, report);
        retain(alliances, report.observerAllianceID, report);
      }
      const actor = state.actors?.[flight.actorIDs?.[0]];
      const corporationID = Number(actor?.pilot?.corporationID || actor?.corporationID) || 0;
      const allianceID = Number(actor?.pilot?.allianceID || actor?.allianceID) || 0;
      const received = [corporations.get(corporationID), alliances.get(allianceID)]
        .filter(r => r && r.observedAtMs > (flight.huntCancelledAtMs || 0))
        .sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
      if (received && newer(received, flight.receivedHuntReport)) {
        flight.receivedHuntReport = copy(received);
        markDirty(flight, { actors: false });
      } else if (flight.receivedHuntReport && flight.receivedHuntReport.expiresAtMs <= now) {
        flight.receivedHuntReport = null;
        markDirty(flight, { actors: false });
      }
      deliver(flight);
    }
  }
  return Object.assign(relay, { readFactionReports, readFactionSightings, readFactionHelpActivity, rawHomePlayerStanding });
}

module.exports = { createHunterReportRelay, HOME_REPORT_WORKER_ROLES, homeReportExempt, homePoliceFlight,
  rawHomePlayerStanding: (characterID, factionID, systemID, now) =>
    activeRelay?.rawHomePlayerStanding(characterID, factionID, systemID, now) ?? NaN,
  readFactionReports: (flight, now) => activeRelay?.readFactionReports(flight, now) || [],
  readFactionSightings: now => activeRelay?.readFactionSightings(now) || [],
  readFactionHelpActivity: now => activeRelay?.readFactionHelpActivity(now) ||
    { available: false, sightings: [], hunts: [], huntCount: 0, omittedHunts: 0 } };
