"use strict";

// LANE A2 (item 87 P1) - the composition root the runtime wiring hands over.
//
// The runtime's flight block (wiring.js, A1's createCorpFlightRuntime) builds
// the corp flight ENGINE; this file builds the pieces that sit on it - the corp
// route book, the hauler/relocation/pod mover, the miner flight - and exposes
// them as ONE lazy object. The wiring hands slices of it to the factories it
// builds earlier (couriers, centerHauls, the simulation, the haul presence):
// those closures read this object at CALL time, because the runtime is built
// after them, and only when the switch is on.
//
//   createCorpFlightComposition({ flights, store, routes?, getShortestPath?,
//                                 gateBetween?, waysOf?, haul?, miner?, getMember?, log, now })
//     planTrip(request)        -> the courier/center-haul flightTrip: it makes
//                                 sure the member has a mover (flights.ensure)
//                                 and asks the haul mover for the leg
//     miner()                  -> { beginWindow, endWindow, killedFor, clearKill }
//                                 (the simulation's flightMiner dep)
//     flights()                -> the createCorpFlights engine
//     flightOf(characterID)    -> the member's mover or null
//     routeBook                -> getRoute(routeID) for createCorpFlights
//     flightsActive()          -> true while this composition is alive
//
// Defaults are the real world: marketTopology's plain shortest gate path and
// worldData's gates (lazy requires: a test or a build without the world never
// loads them). Every dependency is injectable.

const { createCorpRouteBook } = require("./playerCorpFlightRoutes");
const { createCorpHaulMover } = require("./playerCorpFlightHaul");
const { createCorpMinerFlights } = require("./playerCorpFlightMiner");
const { createCorpWings, MAX_WING_SIZE } = require("./playerCorpWings");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// The named modApi boundary (modApi.test): engine domains are read inside the
// functions, never required by path from here.
const modApi = require("../../modApi");

// The plain gate path: marketTopology's shortest path (the same topology the
// flight journey plans on), loaded lazily so an unwired/unit build never loads
// the market services.
function defaultShortestPath(fromSystemID, toSystemID) {
  return modApi.marketTopology
    .getShortestPath(Number(fromSystemID), Number(toSystemID)) || [];
}

// The gate in `fromSystemID` that leads to `toSystemID` and its counterpart:
// both directions exist because the path is a real stargate connection
// (checkedPath proves each edge both ways).
function defaultGateBetween(fromSystemID, toSystemID) {
  const worldData = modApi.worldData;
  const find = (source, target) => (worldData.getStargatesForSystem(Number(source)) || [])
    .find((gate) => Number(gate && gate.destinationSolarSystemID) === Number(target)) || null;
  const source = find(fromSystemID, toSystemID);
  const destination = find(toSystemID, fromSystemID);
  if (!source || !destination) return null;
  return { sourceGateID: toPositiveInt(source.itemID, 0), destinationGateID: toPositiveInt(destination.itemID, 0) };
}

function createCorpFlightComposition(deps = {}) {
  const flights = deps.flights;
  if (!flights || typeof flights.get !== "function") {
    throw new TypeError("createCorpFlightComposition requires flights (createCorpFlights)");
  }
  const store = deps.store || null;
  const log = deps.log || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const getMember = typeof deps.getMember === "function"
    ? deps.getMember
    : store && typeof store.getMember === "function" ? (characterID) => store.getMember(characterID) : null;
  const routeBook = deps.routes || createCorpRouteBook({
    getShortestPath: typeof deps.getShortestPath === "function" ? deps.getShortestPath : defaultShortestPath,
    gateBetween: typeof deps.gateBetween === "function" ? deps.gateBetween : defaultGateBetween,
    now,
  });
  // R4 (rally batch 1 follow-up): a flight claim whose op is closed/gone (same nextSerial rule as the op's own B1
  // check) is cleared whenever the miner/haul/duty readers meet it, not only at the next rally. An OPEN op's claim,
  // and a claim nobody can vouch for ("unknown"), stay held. Returns true when the claim was cleared.
  function releaseStaleClaim(mover) {
    if (!mover || !mover.opID) return false;
    try {
      const ops = typeof deps.ops === "function" ? deps.ops() : deps.ops;
      if (!ops || typeof ops.claimState !== "function" || typeof flights.clearOp !== "function") return false;
      const member = getMember ? getMember(mover.characterID) : null;
      const corporationID = toPositiveInt(mover.corpID, 0) || toPositiveInt(member && member.corporationID, 0);
      if (!corporationID || ops.claimState(corporationID, mover.opID) !== "stale") return false;
      const held = mover.opID;
      const cleared = flights.clearOp(mover.characterID);
      if (cleared && cleared.success === false) return false;
      if (log) log.info(`[PlayerCorpFlights] stale op claim ${held} cleared for ${mover.characterID}`);
      return true;
    } catch (_error) {
      return false;
    }
  }
  const haul = deps.haul || createCorpHaulMover({ flights, routes: routeBook, waysOf: deps.waysOf, log, now, releaseStaleClaim });
  const minerFlight = deps.miner || createCorpMinerFlights({ flights, routes: routeBook, crew: deps.crew || null, log, now, releaseStaleClaim });

  // Item 87 fixC (RV-87 finding 7; design section 8a, owner A3 IN): lane D2's
  // wings in the RUNNING product. The module sits on the frozen engine and is
  // driven from the window starts/ends the simulation already sends through
  // this composition: same role AND same center members fly ONE multi-actor
  // flight (corp_wing:<lead>), an op draft breaks it (ops' breakForOp), a
  // window end takes its member out, a lost hull takes only that member out.
  // The switch is the same playerCorpFlightsEnabled: wiring passes it as
  // wingsEnabled and reads it at call time; off = nothing forms, cleanup still
  // clears (the wing module's own rule).
  const wingsEnabled = typeof deps.wingsEnabled === "function" ? deps.wingsEnabled
    : typeof deps.isEnabled === "function" ? deps.isEnabled : () => true;
  // Best-effort: the wings need the foundation's formWing/dissolveWing surface;
  // a test fake (or an older base) without it simply keeps flying solo - a wing
  // layer is never a construction failure for the flight layer.
  let wings = deps.wings || null;
  if (!wings) {
    try {
      wings = createCorpWings({
        engine: flights,
        readRow: (characterID) => {
          try {
            return store && typeof store.getSimulation === "function" ? store.getSimulation(characterID) : null;
          } catch (_error) {
            return null;
          }
        },
        isEnabled: wingsEnabled,
        now,
        log,
      });
    } catch (_error) {
      wings = null;
    }
  }

  // The roles a corp pilot can fly a window for (careerRole values). Anything
  // else (industrialist, ...) never wings.
  const WING_ROLES = new Set(["miner", "combat", "explorer", "logistics"]);

  // Item 87 fixC2 (RV-87 60(b); design 8a "same role and center"): a member's
  // center is the CORPORATION's operation center - the station basePlacement
  // places it at (the HQ when it has none), the same source lane C reads - not
  // its home station. Two members placed at one center with different home
  // stations DO wing. Without centers (an unwired/test build) the home station
  // (then the home system) is the fallback.
  const basePlacement = deps.basePlacement && typeof deps.basePlacement.baseOf === "function"
    ? deps.basePlacement : null;
  function centerOf(member) {
    if (basePlacement) {
      try {
        const base = basePlacement.baseOf(member);
        const stationID = toPositiveInt(base && base.stationID, 0);
        if (stationID) return stationID;
      } catch (_error) {
        // fall through to the home station
      }
    }
    return toPositiveInt(member && member.homeStationID, 0) || toPositiveInt(member && member.homeSystemID, 0);
  }

  function wingRoleOf(member) {
    const role = String((member && member.careerRole) || "");
    return WING_ROLES.has(role) ? role : "";
  }

  function simulationRowOf(characterID) {
    try {
      return store && typeof store.getSimulation === "function" ? store.getSimulation(characterID) : null;
    } catch (_error) {
      return null;
    }
  }

  // A window is open at `at` when the intent the simulation saved at its start
  // covers that moment (withIntent: windowStartMs/windowEndMs).
  function windowOpenAt(row, at) {
    const intent = row && row.flight && row.flight.windowIntent;
    if (!intent) return false;
    const start = Number(intent.windowStartMs) || 0;
    const end = Number(intent.windowEndMs) || 0;
    return start > 0 && end > start && at >= start && at < end;
  }

  // The window key the flight/loss rows use: pcs:<characterID>:<serial>, from
  // the open window's intent (row.serial is the fallback).
  function tripKeyOf(characterID, row) {
    const intent = row && row.flight && row.flight.windowIntent;
    const serial = Math.trunc(Number((intent && intent.serial) || (row && row.serial) || 0) || 0);
    return `pcs:${characterID}:${serial}`;
  }

  // Item 87 fixC2 (RV-87 61): a WAVE is one corporation's window starts in one
  // pass (the simulation passes the same `at`). The member list and every
  // member's simulation row are read ONCE per wave and reused by the later
  // starts of the same wave - O(N), not O(N^2) - while the caller's own row is
  // refreshed from its request at each start (a peer that just started is
  // visible to the next one). Bounded so a long run cannot grow it.
  const WAVE_CACHE_MAX = 16;
  const waves = new Map();
  function waveOf(corporationID, atMs) {
    const key = `${corporationID}|${Math.trunc(Number(atMs) || 0)}`;
    const known = waves.get(key);
    if (known) return known;
    let members = [];
    try {
      members = store && typeof store.listMembers === "function" ? store.listMembers({ corporationID }) : [];
    } catch (_error) {
      members = [];
    }
    const wave = { members: Array.isArray(members) ? members : [], rows: new Map() };
    if (waves.size >= WAVE_CACHE_MAX) waves.clear();
    waves.set(key, wave);
    return wave;
  }
  function waveRow(wave, characterID) {
    const id = toPositiveInt(characterID, 0);
    if (!id) return null;
    if (!wave.rows.has(id)) wave.rows.set(id, simulationRowOf(id));
    return wave.rows.get(id);
  }
  function noteWaveRow(wave, row) {
    const id = toPositiveInt(row && row.characterID, 0);
    if (id) wave.rows.set(id, row || null);
  }

  // Item 87 fixC2 (RV-87 59; design 8a): the ONE duty site a wing works - the
  // lead's frozen window plan (its system/belt/site). A riding member's window
  // plan is aligned to it by the simulation; this reports it. Null for the
  // lead (its own plan IS the site), a solo member, or a lead plan with no site.
  function wingSiteOf(characterID, { atMs = 0, corporationID = 0 } = {}) {
    const id = toPositiveInt(characterID, 0);
    if (!id) return null;
    const mover = typeof flights.get === "function" ? flights.get(id) : null;
    if (!mover || !Array.isArray(mover.members) || mover.members.length < 2) return null;
    const leadID = toPositiveInt(mover.leadCharacterID, 0) || toPositiveInt(mover.characterID, 0);
    if (!leadID || leadID === id) return null;
    const leadRow = atMs && corporationID
      ? waveRow(waveOf(corporationID, atMs), leadID)
      : simulationRowOf(leadID);
    const planned = leadRow && leadRow.flight && leadRow.flight.windowIntent
      && leadRow.flight.windowIntent.planned;
    if (!planned || !toPositiveInt(planned.systemID, 0)) return null;
    return {
      leaderID: leadID,
      systemID: toPositiveInt(planned.systemID, 0),
      beltID: toPositiveInt(planned.beltID, 0),
      siteID: toPositiveInt(planned.siteID, 0),
      resourceFamily: String(planned.resourceFamily || ""),
      activity: String(planned.activity || ""),
      jumps: Math.max(0, Math.trunc(Number(planned.jumps) || 0)),
    };
  }

  // Item 87 fixC3 (RV-87 69; design section 3): a window whose frozen plan is a
  // MISSION (planned.mission, or activity "mission") is flown solo - the pilot
  // goes to the agent's station, docks, accepts and delivers. It never joins a
  // wing (as caller or as peer): riding would drop its own mission flight and
  // book the mission pay under the wing's system.
  function missionPlannedRow(row) {
    const planned = row && row.flight && row.flight.windowIntent && row.flight.windowIntent.planned;
    if (!planned) return false;
    return String(planned.activity || "") === "mission" || Boolean(planned.mission);
  }

  // Item 87 fixR7 (FINAL-87-R6 N1): the work site a frozen MINING plan names.
  // Same truth as the settle guard's (system + belt/site), so the hull, the
  // booking and the rocks never disagree. Null when the plan has no site.
  function miningSiteOf(row) {
    const planned = row && row.flight && row.flight.windowIntent && row.flight.windowIntent.planned;
    if (!planned || String(planned.activity || "") !== "mining") return null;
    const systemID = toPositiveInt(planned.systemID, 0);
    if (!systemID) return null;
    return { systemID, spotID: toPositiveInt(planned.beltID || planned.siteID, 0) };
  }

  // Item 87 fixR8 (FINAL-87-R7 W, sweep): the journey state of a mover, read the
  // way the miner flight's own beginWindow reads it (playerCorpFlightMiner.js).
  function journeyStatusOf(mover) {
    return mover && mover.missionJourney ? String(mover.missionJourney.status || "") : "";
  }
  // A miner's flight that is flying HOME (a window's return leg) is not working
  // a site: it is never a wing candidate and never the mover a wing forms around.
  function onReturnLeg(mover) {
    const status = journeyStatusOf(mover);
    return status === "returning" || status === "returned";
  }
  // The miner flight refuses to begin a window while a leg is still flying
  // (CORP_FLIGHT_IN_TRANSIT / CORP_FLIGHT_NOT_DOCKED): the window books virtual
  // and the mover finishes its leg. A wing must not be formed around that mover
  // either, or its peers' hulls would be taken along on a leg to nowhere.
  // A caller already ON a wing (a restart resumes it: the wing's own journey is
  // the one flight) is not a solo leg: it resumes, as before.
  function legStillFlying(mover) {
    if (!mover || (Array.isArray(mover.members) && mover.members.length >= 2)) return false;
    const status = journeyStatusOf(mover);
    if (status) return !["arrived", "returned"].includes(status);
    return Boolean(mover.phase && String(mover.phase) !== "docked");
  }
  // The member whose mover (and frozen plan) says where this id's flight goes:
  // the wing's lead for a member of a flying wing, else the id itself.
  function flightLeadOf(characterID) {
    const mover = typeof flights.get === "function" ? flights.get(characterID) : null;
    if (!mover || !Array.isArray(mover.members) || mover.members.length < 2) return characterID;
    return toPositiveInt(mover.leadCharacterID, 0) || toPositiveInt(mover.characterID, 0) || characterID;
  }

  // Item 87 fixR7 (FINAL-87-R6 N1) + fixR8 (FINAL-87-R7 W): the wing module cuts
  // the candidates into chunks of MAX_WING_SIZE by id and the lowest id of a
  // chunk is its lead; the lead's own flight is the one the wing flies. A flying
  // UNIT (a solo miner, or a whole flying wing) whose frozen plan is not at its
  // chunk lead's site (system AND belt/site) must not be absorbed: its hulls
  // would be carried to a site it does not mine while its pay stays booked on
  // its own. It keeps flying its own plan. Dropping a unit changes the chunks,
  // so it repeats until none is left (each pass drops one unit: it ends). The
  // caller is never dropped: its plan is aligned to the wing's site (fixC2) or
  // it leaves the wing (fixR6 X1) at its own window start.
  function dropForeignSites(byID, selfID, ownRow, wave) {
    const rowOf = (id) => (id === selfID && ownRow ? ownRow : waveRow(wave, id));
    const siteOfUnit = (leadID) => miningSiteOf(rowOf(leadID));
    const selfUnit = flightLeadOf(selfID);
    for (let guard = byID.size; guard > 0; guard -= 1) {
      const ids = [...byID.keys()].sort((a, b) => a - b);
      let foreign = 0;
      for (let from = 0; from < ids.length && !foreign; from += MAX_WING_SIZE) {
        const chunk = ids.slice(from, from + MAX_WING_SIZE);
        const leadUnit = flightLeadOf(chunk[0]);
        const leadSite = siteOfUnit(leadUnit);
        if (!leadSite) continue;
        for (const id of chunk) {
          const unit = flightLeadOf(id);
          if (unit === leadUnit || unit === selfUnit) continue;
          const site = siteOfUnit(unit);
          if (site && (site.systemID !== leadSite.systemID || site.spotID !== leadSite.spotID)) { foreign = unit; break; }
        }
      }
      if (!foreign) return;
      for (const id of [...byID.keys()]) if (flightLeadOf(id) === foreign) byID.delete(id);
    }
  }

  // The same role+center pilots that may share ONE flight with `member` at its
  // window start: active peers of the corporation, same role and center, no
  // hold or op, whose own window is open and whose mover exists (its window
  // start made it). A member already in a wing brings that whole wing along,
  // so a re-form never drops a flying member (form() keeps exactly the set).
  // `ownRow` is the row the caller just saved (its window opening now).
  function wingCandidates(member, atMs, ownRow = null) {
    const role = wingRoleOf(member);
    const centerID = centerOf(member);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const selfID = toPositiveInt(member && member.characterID, 0);
    if (!role || !centerID || !corporationID || !selfID) return { role, centerID, candidates: [] };
    const wave = waveOf(corporationID, atMs);
    if (ownRow) noteWaveRow(wave, ownRow);
    if (missionPlannedRow(ownRow || waveRow(wave, selfID))) return { role, centerID, candidates: [] };
    // fixR8 (sweep): a miner whose previous leg is still flying books this window
    // virtual (beginWindow): it forms nothing and is carried by nothing.
    if (role === "miner" && typeof flights.get === "function" && legStillFlying(flights.get(selfID))) {
      return { role, centerID, candidates: [] };
    }
    const byID = new Map();
    const add = (characterID, row, isSelf) => {
      const id = toPositiveInt(characterID, 0);
      if (!id || byID.has(id)) return;
      byID.set(id, {
        characterID: id, role, centerID,
        tripKey: tripKeyOf(id, row || waveRow(wave, id)),
      });
    };
    for (const raw of wave.members) {
      const peer = raw || {};
      const characterID = toPositiveInt(peer.characterID, 0);
      if (!characterID) continue;
      if (String(peer.state || "active") !== "active") continue;
      if (wingRoleOf(peer) !== role || centerOf(peer) !== centerID) continue;
      const isSelf = characterID === selfID;
      const row = isSelf && ownRow ? ownRow : waveRow(wave, characterID);
      if (row && (row.hold || row.op)) continue;         // called to an op or on a trip
      if (missionPlannedRow(row)) continue;              // fixC3 (69): a mission pilot flies solo
      if (!isSelf && !windowOpenAt(row, atMs)) continue; // only an open window rides
      if (!isSelf) {
        // Its window start actually made a flight (an idle or refused window
        // stays docked and never appears in space on someone else's flight).
        const peerMover = typeof flights.get === "function" ? flights.get(characterID) : null;
        const out = peerMover && (peerMover.missionJourney ||
          (peerMover.phase && String(peerMover.phase) !== "docked"));
        if (!out) continue;
        // fixR8 (sweep): a miner flying HOME is not working a site.
        if (role === "miner" && onReturnLeg(peerMover)) continue;
      }
      add(characterID, row, isSelf);
    }
    // The caller's window is opening now: it is a candidate even before its own
    // row intent is visible to the peers' filter.
    if (!byID.has(selfID)) add(selfID, ownRow || waveRow(wave, selfID), true);
    // Every wing a candidate already belongs to comes whole (never split a
    // flying wing by naming only the members whose windows are open now).
    for (const candidate of [...byID.values()]) {
      const mover = typeof flights.get === "function" ? flights.get(candidate.characterID) : null;
      if (!mover || !Array.isArray(mover.members) || mover.members.length < 2) continue;
      for (const entry of mover.members) {
        if (!entry || entry.killed) continue;
        add(entry.characterID, waveRow(wave, entry.characterID), false);
      }
    }
    // fixR7 (N1) + fixR8 (FINAL-87-R7 W): see dropForeignSites.
    if (role === "miner") dropForeignSites(byID, selfID, ownRow, wave);
    return { role, centerID, candidates: [...byID.values()] };
  }

  // One formation pass at a window start. Returns the mover the member now
  // RIDES (a non-lead member of a wing: the wing's journey is the one journey,
  // so the member's own flight start is skipped), else null (solo or wing lead -
  // the lead's own window start flies the wing).
  function formWingAtWindowStart(member, atMs, ownRow = null) {
    if (!wings || !wingsEnabled()) return null;
    const characterID = toPositiveInt(member && member.characterID, 0);
    if (!characterID) return null;
    const { role, centerID, candidates } = wingCandidates(member, atMs, ownRow);
    if (!role || !centerID || candidates.length < 2) return null;
    let result = null;
    try {
      result = wings.planAndForm(candidates, { atMs });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpFlights] wing formation for ${characterID} failed: ${error.message}`);
      return null;
    }
    if (!result || result.success !== true) return null;
    const mover = flights.get(characterID);
    if (!mover || String(mover.flightID || "") === `corp:${characterID}`) return null;
    if (Number(mover.leadCharacterID) === characterID) return null;
    // fixC2: the site this wing works (the lead's frozen window plan).
    return {
      mover,
      wingSite: wingSiteOf(characterID, { atMs, corporationID: toPositiveInt(member.corporationID, 0) }),
    };
  }

  // A member's window closed (or a hold cut it): it leaves its wing first -
  // the rest re-form (>= 2) or go solo (1) inside the wing module - so the
  // member's own returnHome then runs on its solo mover, never the wing's.
  function windowEnded(characterID, atMs, { carry = true } = {}) {
    const id = toPositiveInt(characterID, 0);
    if (!wings || !id) return;
    const mover = typeof flights.get === "function" ? flights.get(id) : null;
    if (!mover) return;
    try {
      wings.breakForOp([id], { atMs, reason: "window-end", carry });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpFlights] wing end for ${id} failed: ${error.message}`);
    }
  }

  // Item 87 fixR6 (FINAL-87 X3; design section 4): Local and the station guest
  // list follow the flight. The member service reads the flight at publish time;
  // this tells the owner (deps.onPresence([characterID])) WHEN the member's
  // presence changed: undock (in space at a system), system change, dock (berth).
  // One upsert per transition: the last published signature is kept per member.
  // A first sight of a docked member changes nothing (it shows docked already).
  const onPresence = typeof deps.onPresence === "function" ? deps.onPresence : null;
  const presenceSig = new Map();
  let batching = false;                  // true only while queuePresenceOf runs (the tick path)
  const queuedPresence = new Set();
  function notePresence(characterID) {
    if (!onPresence) return;
    const id = toPositiveInt(characterID, 0);
    const mover = id && typeof flights.get === "function" ? flights.get(id) : null;
    if (!mover) return;
    const flying = Boolean(mover.phase && String(mover.phase) !== "docked");
    const signature = flying ? `s:${toPositiveInt(mover.currentSystemID, 0)}` : `d:${toPositiveInt(mover.stationID, 0)}`;
    const prior = presenceSig.get(id);
    presenceSig.set(id, signature);
    if (prior === signature || (prior === undefined && !flying)) return;
    // Perf (87-perf A): inside a scheduler pass the id is queued and the pass end publishes
    // ALL of them in one call (flushPresence); the service reads the flight at publish time.
    if (batching) { queuedPresence.add(id); return; }
    publishPresenceIds([id]);
  }
  function publishPresenceIds(ids) {
    try {
      onPresence(ids);
    } catch (error) {
      if (log) log.warn(`[PlayerCorpFlights] presence publish for ${ids.join(",")} failed: ${error.message}`);
    }
  }
  // Every member the mover carries (a wing's riders share its position). The tick path:
  // transitions are queued for the pass-end flush (one publish per pass, not one per mover).
  function presenceIdsOf(mover) {
    return Array.isArray(mover.members) && mover.members.length
      ? mover.members.map((entry) => entry && entry.characterID) : [mover.characterID];
  }
  function notePresenceOf(mover) {
    if (!mover) return;
    for (const id of presenceIdsOf(mover)) notePresence(id);
  }
  // The engine's tick path (wiring onTicked): the same transition test, but the id is QUEUED and
  // flushPresence (the engine's onPassEnd) publishes the whole pass in ONE call.
  function queuePresenceOf(mover) {
    if (!mover) return;
    batching = true;
    try {
      for (const id of presenceIdsOf(mover)) notePresence(id);
    } finally {
      batching = false;
    }
  }
  // The pass end (deps.onPassEnd of the engine): ONE publish for every transition the pass queued.
  // A batch the owner refuses is retried member by member, so one bad member loses nobody else.
  function flushPresence() {
    if (!queuedPresence.size) return 0;
    const ids = [...queuedPresence];
    queuedPresence.clear();
    if (!onPresence) return 0;
    try {
      onPresence(ids);
    } catch (error) {
      if (log) log.warn(`[PlayerCorpFlights] presence publish of ${ids.length} member(s) failed: ${error.message}; retrying one by one`);
      for (const id of ids) publishPresenceIds([id]);
    }
    return ids.length;
  }

  function memberOf(characterID) {
    const id = toPositiveInt(characterID, 0);
    if (!id || !getMember) return null;
    try {
      return getMember(id) || null;
    } catch (_error) {
      return null;
    }
  }

  // A mover exists for a member once createCorpFlights.ensure has seen it. The
  // wiring never called ensure, so the composition does: the first trip or
  // window of a member makes its mover (restoring the row's flight state for a
  // restart, BC4).
  function ensureMember(characterID, at) {
    const id = toPositiveInt(characterID, 0);
    if (!id) return null;
    const existing = flights.get(id);
    if (existing) {
      // item 26b C3: a base change deferred while the flight worked completes at its next use.
      if (typeof flights.followBase === "function") {
        try { flights.followBase(id, "use", Number.isFinite(Number(at)) ? Number(at) : now()); } catch (_error) { /* never fails a use */ }
      }
      return existing;
    }
    if (typeof flights.ensure !== "function") return null;
    const member = memberOf(id);
    if (!member) return null;
    try {
      return flights.ensure(member, Number.isFinite(Number(at)) ? Number(at) : now()) || null;
    } catch (_error) {
      return null;
    }
  }

  // Item 87 lane D1: the flight layer's docking hook. A mover with an op claim
  // that docks (or a journey that holds at a station anchor - the rally) is
  // reported to ops so the cargo drop happens THERE, never at issue time
  // (BC2 i); listeners (tests, other lanes) get the same event.
  const opsOf = typeof deps.ops === "function" ? deps.ops : () => deps.ops || null;
  const dockedHooks = [];
  function notifyDocked(mover, stationID, at) {
    if (!mover) return;
    const station = toPositiveInt(stationID, 0);
    if (mover.opID) {
      const ops = opsOf();
      if (ops && typeof ops.emergencyDocked === "function") {
        const member = memberOf(mover.characterID);
        const corporationID = toPositiveInt(member && member.corporationID, 0);
        if (corporationID) {
          try {
            const answered = ops.emergencyDocked({
              corporationID, opID: mover.opID, characterID: mover.characterID, stationID: station,
            });
            if (answered && answered.success === false && answered.errorMsg !== "PLAYER_CORP_OP_NOT_FOUND" && log) {
              log.warn(`[PlayerCorpFlights] emergency dock ${mover.characterID} at ${station}: ${answered.errorMsg}`);
            }
          } catch (error) {
            if (log) log.warn(`[PlayerCorpFlights] emergency dock ${mover.characterID} failed: ${error.message}`);
          }
        }
      }
    }
    for (const hook of dockedHooks) {
      try {
        hook(mover, station, at);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpFlights] docked hook failed for ${mover.flightID || mover.characterID}: ${error.message}`);
      }
    }
  }

  function planTrip(request = {}) {
    const characterID = toPositiveInt(request.characterID, 0);
    if (!characterID) return { success: false, errorMsg: "CORP_TRIP_NO_MEMBER" };
    ensureMember(characterID, request.at);
    return haul.planTrip(request);
  }

  const miner = Object.freeze({
    beginWindow(request = {}) {
      const member = request.member || memberOf(request.characterID);
      const characterID = toPositiveInt(member && member.characterID, 0) || toPositiveInt(request.characterID, 0);
      if (characterID) ensureMember(characterID, request.at);
      // Item 87 fixC: the same role+center members of an open window form/resume
      // ONE wing first. A non-lead member rides it (the wing's journey is the
      // one journey), so its own flight is not started.
      const at = Number.isFinite(Number(request.at)) ? Number(request.at) : now();
      const riding = member && characterID ? formWingAtWindowStart(member, at, request.row) : null;
      if (riding) {
        notePresence(characterID);
        return {
          success: true, riding: true, flightID: riding.mover.flightID,
          ...(riding.wingSite ? { wingSite: riding.wingSite } : {}),
        };
      }
      const begun = minerFlight.beginWindow(request);
      notePresence(characterID);
      return begun;
    },
    // fixR6 (FINAL-87 X1): a rider that cannot work its wing's site leaves the
    // wing at window start and flies its own frozen plan solo (the same flight
    // a member that never wung would have started).
    leaveWing(request = {}) {
      const member = request.member || memberOf(request.characterID);
      const characterID = toPositiveInt(member && member.characterID, 0) || toPositiveInt(request.characterID, 0);
      if (!characterID) return { success: false, errorMsg: "CORP_TRIP_NO_MEMBER" };
      const at = Number.isFinite(Number(request.at)) ? Number(request.at) : now();
      // fixR9w: this member leaves to START its own flight, not to fly home: it
      // takes no copy of the wing's journey (beginWindow would refuse it).
      windowEnded(characterID, at, { carry: false });
      ensureMember(characterID, at);
      const begun = minerFlight.beginWindow(request);
      notePresence(characterID);
      return begun;
    },
    endWindow(characterID, at) {
      const atMs = Number.isFinite(Number(at)) ? Number(at) : now();
      windowEnded(characterID, atMs);
      ensureMember(characterID, at);
      const ended = minerFlight.endWindow(characterID, at);
      notePresence(characterID);
      return ended;
    },
    killedFor: (characterID, serial) => minerFlight.killedFor(characterID, serial),
    clearKill: (characterID, serial) => minerFlight.clearKill(characterID, serial),
    registerRole: () => minerFlight.registerRole(),
  });

  // The b33 crew hand-off hook is registered once, when the composition exists
  // (the foundation only fires a role handler that is there before the tick).
  miner.registerRole();

  // Item 87 [87-window-start]: lane B's role flights (combat/explorer/
  // logistics) over the same engine. Loaded lazily and best-effort: an
  // integration branch may not carry lane B's module yet, and a build without
  // it must keep role windows virtual (the simulation's flightRoles dep then
  // stays null). registerAll() puts each role's onTick/onLoad on the engine,
  // so the flight holds at its point and flies home at the window's end.
  let roleFlights = null;
  let roleFlightsLoaded = false;
  function roles() {
    if (roleFlightsLoaded) return roleFlights;
    roleFlightsLoaded = true;
    try {
      const { createCorpRoleFlights } = require("./playerCorpRoleFlights");
      // fixR11: a wing's mover goes home only when its LAST member's window has ended; the duty flight reads each
      // member's own window end from the role intent the window start saved on its row.
      const memberWindowEndMs = (characterID) => {
        const row = store && typeof store.getSimulation === "function" ? store.getSimulation(characterID) : null;
        const intent = row && row.flight && row.flight.intent;
        return intent ? Number(intent.windowEndMs) || 0 : 0;
      };
      const built = createCorpRoleFlights({ flights, log, now, memberWindowEndMs, releaseStaleClaim });
      try {
        built.registerAll();
      } catch (error) {
        if (log) log.warn(`[PlayerCorpFlights] role registration failed: ${error.message}`);
      }
      // Item 87 fixC (A3): the same wing pass at a role window's start. A member
      // riding a wing keeps its own planned intent (the settle books the window
      // the same way) but starts no flight of its own - the wing is the one
      // journey. The lead (or a solo member) starts normally.
      roleFlights = Object.freeze({
        ...built,
        startForMember(member, request = {}) {
          const at = Number.isFinite(Number(request.at)) ? Number(request.at) : now();
          const riding = member ? formWingAtWindowStart(member, at, request.row) : null;
          if (riding) {
            const role = typeof built.roleOf === "function" ? built.roleOf(member) : null;
            const roleModule = role && built.byRole ? built.byRole[role] : null;
            // fixC2: the booking intent names the WING's system - the one the
            // member actually flew - not its own planned system.
            const workSystemID = riding.wingSite && riding.wingSite.systemID
              ? riding.wingSite.systemID : request.systemID;
            const intent = roleModule && typeof roleModule.planIntent === "function"
              ? roleModule.planIntent({
                member,
                row: request.row,
                systemID: workSystemID,
                activity: request.activity,
                windowStartMs: request.windowStartMs,
                windowEndMs: request.windowEndMs,
                hullTypeID: request.hullTypeID,
              })
              : null;
            notePresence(member.characterID);
            return {
              success: true, riding: true, flightID: riding.mover.flightID,
              ...(riding.wingSite ? { wingSite: riding.wingSite } : {}),
              ...(intent ? { intent } : {}),
            };
          }
          const started = built.startForMember(member, request);
          notePresence(member && member.characterID);
          return started;
        },
      });
    } catch (error) {
      roleFlights = null;
      if (log && error && error.code !== "MODULE_NOT_FOUND") log.warn(`[PlayerCorpFlights] role flights unavailable: ${error.message}`);
    }
    return roleFlights;
  }

  function onDocked(hook) {
    if (typeof hook === "function") dockedHooks.push(hook);
    return dockedHooks.length;
  }

  // A rally-arrived op flight is "docked" in the design's sense (BC2 i): the
  // journey holds at the station anchor. The foundation only fires a role
  // handler, so the composition registers one for the hauler careers; the ops
  // side ignores arrivals it did not draft.
  function onArrivedAtStation(mover, at) {
    if (!mover || !mover.opID || !mover.missionJourney) return;
    const destination = mover.missionJourney.destination || {};
    const stationID = toPositiveInt(destination.anchorID, 0);
    if (!stationID) return;
    notifyDocked(mover, stationID, at);
  }
  for (const role of ["hauler", "industrialist"]) {
    try {
      flights.registerRole(role, { onArrived: onArrivedAtStation });
    } catch (_error) {
      // a test fake or an older base may not take a role: the dockAt wrapper
      // below still reports real berths.
    }
  }

  // The flight surface ops reads for its draft: the frozen engine, with dockAt
  // reporting a successful berth. A getter (not a copy) so a later replace of
  // any engine method is picked up.
  const flightsView = Object.freeze({
    get: (characterID) => flights.get(characterID),
    ensure: (member, at) => (typeof flights.ensure === "function" ? flights.ensure(member, at) : null),
    assign: (...args) => flights.assign(...args),
    divert: (...args) => flights.divert(...args),
    returnHome: (...args) => flights.returnHome(...args),
    clearOp: (...args) => (typeof flights.clearOp === "function" ? flights.clearOp(...args) : { success: true }),
    // Lane C's op draft reads the claim and persists the pre-op target through
    // the same handle (claimOp/saveFlight), and its ETA is the journey clock.
    claimOp: (...args) => (typeof flights.claimOp === "function" ? flights.claimOp(...args) : { success: true }),
    saveFlight: (...args) => (typeof flights.saveFlight === "function" ? flights.saveFlight(...args) : { success: false, errorMsg: "CORP_FLIGHT_NO_SAVE" }),
    timing: (characterID) => (typeof flights.timing === "function" ? flights.timing(characterID) : null),
    // G1: an op squad takes the member's grid hull over (one hull per pilot).
    // item 26b: the flight follows its member's base (store observer, load, use, rally).
    followBase: (characterID, why, at) => (typeof flights.followBase === "function" ? flights.followBase(characterID, why, at) : { changed: false }),
    takeHull: (characterID) => (typeof flights.takeHull === "function" ? flights.takeHull(characterID) : false),
    hullEntityID: (characterID) => (typeof flights.hullEntityID === "function" ? flights.hullEntityID(characterID) : 0),
    handBack: (characterID, pose) => (typeof flights.handBack === "function" ? flights.handBack(characterID, pose) : false),
    ownerOf: (characterID) => (typeof flights.ownerOf === "function" ? flights.ownerOf(characterID) : null),
    dockAt: (characterID, stationID, at) => {
      if (typeof flights.dockAt !== "function") return { success: false, errorMsg: "CORP_FLIGHT_NO_DOCK" };
      const result = flights.dockAt(characterID, stationID, at);
      if (result && result.success !== false) {
        const mover = flights.get(characterID);
        if (mover) notifyDocked(mover, stationID, at);
      }
      return result;
    },
  });

  return Object.freeze({
    flights: () => flights,
    flightsView: () => flightsView,
    flightOf: (characterID) => flights.get(toPositiveInt(characterID, 0)) || null,
    // Item 87 R12: the member is held by a corp operation (its mover's opID claim).
    heldByOp: (characterID) => Boolean((flights.get(toPositiveInt(characterID, 0)) || {}).opID),
    flightsActive: () => true,
    // fixR6 (X3): presence follows the flight (see notePresence).
    notePresence,
    notePresenceOf,
    queuePresenceOf,
    flushPresence,
    miner: () => miner,
    roles,
    // Item 87 fixC (A3): lane D2's wings module over the same engine. The ops
    // draft and the hull-loss hook reach it through createCorpWingsBridge.
    wings: () => wings,
    // Item 87 fixC2 (RV-87 59): the wing's ONE duty site, for the simulation's
    // window-plan alignment (system/belt/site of the lead's frozen plan).
    wingSiteOf,
    onDocked,
    planTrip,
    routeBook,
    ensureMember,
  });
}

// Item 87 fixC (A3): the lazy wings bridge the ops draft and the hull-loss hook
// use. The wings module is built WITH the flight composition, after ops and the
// runtime, so both resolve it at call time through this small stable object;
// without a composition (or with the switch off, when no composition exists)
// they answer as a no-op.
function createCorpWingsBridge(getComposition) {
  const moduleOf = () => {
    const composition = typeof getComposition === "function" ? getComposition() : getComposition;
    return composition && typeof composition.wings === "function" ? composition.wings() : null;
  };
  return Object.freeze({
    breakForOp(characterIDs, info = {}) {
      const wings = moduleOf();
      return wings && typeof wings.breakForOp === "function"
        ? wings.breakForOp(characterIDs, info)
        : { success: true, broken: [] };
    },
    onMemberLost(characterID, info = {}) {
      const wings = moduleOf();
      return wings && typeof wings.onMemberLost === "function"
        ? wings.onMemberLost(characterID, info)
        : { success: true, replayed: true, wing: null };
    },
  });
}

// Item 87 fixC (A3): the hull-loss hook the corp flight runtime is built with.
// A lost hull books the member's 73c marker ONCE (the simulation's own fixB
// dedupe; this hook never books) and takes only that member out of its wing -
// the rest keep the wing (re-form >= 2, solo at 1).
function createCorpWingLossHook(d = {}) {
  const getComposition = d.getComposition;
  const markHullLost = typeof d.markHullLost === "function" ? d.markHullLost : null;
  const hullOf = typeof d.hullOf === "function" ? d.hullOf : () => null;
  const log = d.log || null;
  const bridge = createCorpWingsBridge(getComposition);
  return function onCorpHullLost(flight, actorID, at) {
    if (markHullLost) {
      let hull = null;
      try { hull = hullOf(actorID); } catch (_error) { hull = null; }
      const marked = markHullLost(actorID, {
        atMs: at, systemID: Number(flight && flight.currentSystemID) || 0,
        shipTypeID: hull ? Number(hull.typeID) || 0 : 0,
      });
      if (marked && marked.success === false && log) {
        log.warn(`[PlayerCorpFlights] killed hull of ${actorID} not marked lost: ${marked.errorMsg || "unknown"}`);
      }
    }
    try {
      bridge.onMemberLost(actorID, { atMs: at });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpFlights] wing loss of ${actorID} failed: ${error.message}`);
    }
  };
}

module.exports = {
  createCorpFlightComposition,
  createCorpWingsBridge,
  createCorpWingLossHook,
  defaultGateBetween,
  defaultShortestPath,
};
