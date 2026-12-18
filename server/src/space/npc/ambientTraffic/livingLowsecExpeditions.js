"use strict";
const path = require("path");
const permission = require(path.join(__dirname, "livingLowsecExpeditionPermission"));
const custody = require(path.join(__dirname, "livingFlightAssignments"));
const territories = require(path.join(__dirname, "livingTerritories"));
const orePolicy = require("../../../services/mining/lowsecResourcePolicy");
const oreTargets = require("../../../_secondary/rareOreStockTargets");
const meeting = require("../../../_secondary/empireMiningRendezvous");
const { ordinaryOrderBlocker } = require("../../../_secondary/miningMissions/miningOrderOwnership");
// T2 (b29 perf, measure only): names the parts of one expedition pass in a tick
// profile (EVEJS_TICK_PROFILE=1) and a deep stall report. Untimed, it is one call.
const tickProfiler = require("../../tickProfiler");
const { performance } = require("perf_hooks");
const tp = (label, fn) => tickProfiler.section(label, fn);
const CLOSED = new Set(["complete", "lost", "cancelled"]);
// MINING-REACH r2 + owner 6 Dec 2026: more low-sec traffic. The idle cap is settable
// (livingEconomyLowsecIdleExpeditions, 1-8) and the faction's total cap keeps four request
// trips on top of it: idle 4 = total 8, 6 = 10, 8 = 12. The shipped default is the highest
// number that passed the 10k measurement.
const IDLE_EXPEDITIONS_DEFAULT = 8;
const IDLE_EXPEDITIONS_MAX = 8;
const IDLE_REQUEST_EXPEDITION_RESERVE = 4;
function configuredIdleExpeditions() {
  const raw = Number(require("../../../config").livingEconomyLowsecIdleExpeditions);
  if (!Number.isFinite(raw)) return IDLE_EXPEDITIONS_DEFAULT;
  const whole = Math.trunc(raw);
  return whole >= 1 && whole <= IDLE_EXPEDITIONS_MAX ? whole : IDLE_EXPEDITIONS_DEFAULT;
}
function idleExpeditionsPerFaction() { return configuredIdleExpeditions(); }
function maxExpeditionsPerFaction() { return idleExpeditionsPerFaction() + IDLE_REQUEST_EXPEDITION_RESERVE; }
const IDLE_MAX_JUMPS = 5;
// Deep ores (Arkonor, Bistot, Mercoxit) live only in corridor belts: the corridor policy's reach for empires.
const IDLE_DEEP_MAX_JUMPS = Number(require(path.join(__dirname, "lowsecCorridorPolicy.json")).defaults.maxLowsecJumpsFromEmpireHighsec) || 8;
const gates = require(path.join(__dirname, "../../../config/subsystemGates"));
const deepTrips = () => gates.isEnabled("livingEconomy.empireDeepOres") && gates.isEnabled("livingEconomy.empireDeepOreTrips");
const isDeepOre = typeID => orePolicy.FAMILIES[orePolicy.familyForTypeID(typeID)]?.tier === "deep";
const IDLE_EVALUATE_INTERVAL_MS = 60_000;
// One log line per faction per window: the last idle-check reason and how many deep-ore trips started
// (owner request: see why an empire does or does not go for rare ore).
const IDLE_REPORT_LOG_MS = 10 * 60_000;
// A request attempt this recently means a demand may still be waiting for a miner or an
// escort, so the idle path stands down rather than take the last free one. After a restart
// the memory of requests is empty, so the idle path also waits this long before its first run.
const IDLE_REQUEST_QUIET_MS = 5 * 60_000;
const IDLE_FACTION_IDS = Object.freeze([500001, 500002, 500003, 500004]);

// T3d v3 (perf): the store saves a JSON copy and compares the live row with it. A key holding
// undefined (an empire trip's `idle: undefined`) never compares equal, so every checkpoint that
// saw the flight rewrote it (10k: 'lowsecExpedition' alone in ~half of all flight writes).
function dropUndefinedKeys(op) {
  for (const key of Object.keys(op)) if (op[key] === undefined) delete op[key];
  return op;
}

function isTier3Miner(flight) {
  if (flight?.family !== "miner") return false;
  // Rung is the fleet's hull tier. Older saves may carry only its named tier.
  return flight.rung != null && Number(flight.rung) > 0
    ? Number(flight.rung) === 3 : flight.tier === "experienced";
}

// Owner, 7 October 2026: request trips also admit specialist mining wings.
// Idle trips retain their existing tier-3 selection.
function isRequestMiner(flight) {
  if (flight?.family !== "miner") return false;
  return flight.rung != null && Number(flight.rung) > 0
    ? [3, 4].includes(Number(flight.rung)) : ["experienced", "specialist"].includes(flight.tier);
}

// Escort pilots fly in `convoy`-family flights whose coverage role is `escort` (see
// livingFactionPlacementPolicy ROLE_OPERATING_FAMILY). Qualify by that role, not by a
// family no flight carries; the legacy `escort` family is still accepted.
function isEscortFlight(flight) {
  if (flight?.family === "escort") return true;
  if (flight?.family !== "convoy") return false;
  return flight.coverageRole === "escort" ||
    (Array.isArray(flight.roleSequence) && flight.roleSequence.length > 0 &&
      flight.roleSequence.every(role => role === "escort"));
}

// #330 owner choice (parked): `miningMissionsStopAtOrderedAmount` false (A, default) lets an
// empire order wing fill its hold; true (B) sizes its work to the ordered units and sends it
// home once it holds them. Idle, pirate and unsized trips always fill their holds.
function stopsAtOrder(d, op) {
  return Boolean(op?.empireRequest && !op.idle && !op.pirate && Number(op.requestedUnits) > 0 &&
    d.stopAtOrderedAmount?.() === true);
}
function orderFilled(d, flight) {
  const op = flight?.lowsecExpedition;
  return stopsAtOrder(d, op) && (Number(d.orderUnitsHeld?.(flight, op.typeID)) || 0) >= Number(op.requestedUnits);
}

function createExpeditions(d) {
  const dangerMap = d.danger || require("../../../_secondary/livingDangerMap").shared();
  const lastRequestAtMs = new Map(), nextIdleAtMs = new Map(), idleStatus = new Map();
  let firstIdleCheckAtMs = null;
  const idleLog = new Map(), deepStarted = new Map();
  const logLine = d.log || ((line) => require("../../../utils/logger").info(line));
  const flights = () => Object.values(d.state()?.flights || {});
  const fail = errorMsg => ({ success: false, errorMsg });
  const escortSearch = meeting.createEscortSearch({
    ready: (f, now) => isEscortFlight(f) && (meeting.standby(f) && !d.meetingPinned?.(f, now) || f.phase === "docked" && !f.materialized) && !f.securityAssignment &&
      custody.unreserved(f, meeting.standby(f) ? { handoffOwnerID: f.missionJourney.ownerID } : {}) &&
      (!f.lowsecExpedition || CLOSED.has(f.lowsecExpedition.status)),
    graph: () => d.meetingGraph?.(), allowed: (...args) => d.meetingAllowed(...args),
    mode: typeID => d.meetingMode?.(typeID), visit: (...args) => d.meetingSearchVisit?.(...args),
  });
  const rendezvous = meeting.createRendezvous({ ...d, abort(miner, now, reason) {
    returnHome(miner, now, reason);
    const escort = d.state().flights[miner.lowsecExpedition.escortFlightID];
    if (escort?.lowsecExpedition?.ownerID === miner.lowsecExpedition.ownerID) returnHome(escort, now, "miner-returning");
  } });
  function releaseSettledManifest(flight) {
    if (flight.family === "miner" && flight.phase === "docked" && !flight.missionID && !flight.missionJourney && !d.holdUnits(flight) &&
      ["delivered", "credited", "empty", "lost"].includes(flight.miningManifest?.depositStatus)) {
      flight.miningManifest = null; d.mark(flight);
    }
  }
  function claim(request) {
    return d.beltDispatch ? d.beltDispatch.withPass(() => claimInPass(request)) : claimInPass(request);
  }
  function claimInPass(request) {
    if (d.isTaskHeld?.(`expedition:${request.missionID}`)) return fail("CAPSULEER_TASK_ONE_HOUR_HOLD");
    if (d.enabled && !d.enabled()) return fail("MINING_MISSIONS_DISABLED");
    // One synchronous claim owns these indexes; the next claim sees mutations.
    const rows = flights();
    const occupied = d.beltDispatch?.use(pass => pass);
    const plan = territories.forAudit(territories.forState(d.state()).audit(), { snapshot: true });
    if (!request.idle) {
      const requestFaction = request.factionID || plan.corporation(request.corporationID)?.factionID;
      if (requestFaction) lastRequestAtMs.set(Number(requestFaction), request.nowMs);
    }
    const existing = rows.find(f => f.family === "miner" && f.lowsecExpedition?.ownerID === request.missionID && !CLOSED.has(f.lowsecExpedition.status));
    const eligible = request.idle ? isTier3Miner : isRequestMiner;
    if (existing) return eligible(existing)
      ? { success: true, data: { flightID: existing.flightID } } : fail("MINER_TIER_NOT_ALLOWED");
    const activeByFaction = new Map(), occupiedSites = new Set(), escortsByLocation = new Map();
    for (const flight of rows) {
      const op = flight.lowsecExpedition;
      if (flight.family === "miner" && op && !CLOSED.has(op.status)) {
        const faction = op.factionID || plan.corporation(flight.homeCorporationID)?.factionID;
        activeByFaction.set(faction, (activeByFaction.get(faction) || 0) + 1);
        if (op.site) occupiedSites.add(`${op.site.systemID}:${op.site.anchorID}`);
      }
      if (isEscortFlight(flight) && flight.phase === "docked" && !flight.materialized && custody.unreserved(flight)) {
        const key = `${plan.corporation(flight.homeCorporationID)?.factionID}:${flight.currentSystemID}`;
        if (!escortsByLocation.has(key)) escortsByLocation.set(key, []);
        escortsByLocation.get(key).push(flight);
      }
      releaseSettledManifest(flight);
    }
    let limited = false;
    const supply = new Map();
    const supplied = flight => {
      if (!supply.has(flight)) supply.set(flight, d.supplied(flight));
      return supply.get(flight);
    };
    const selectEscort = !request.idle && escortSearch.selector(rows,
      f => plan.corporation(f.homeCorporationID)?.factionID, supplied, request.nowMs, request.typeID);
    let escortReason = null;
    for (const miner of rows.filter(f => eligible(f) && (!request.nextStopFlightID || request.nextStopFlightID === f.flightID) &&
      !ordinaryOrderBlocker(f, request.missionID) && f.phase === "docked" && !f.materialized &&
      custody.unreserved(f) && !d.holdUnits(f) && (!request.corporationID || f.homeCorporationID === request.corporationID) &&
      (!request.factionID || plan.corporation(f.homeCorporationID)?.factionID === request.factionID))) {
      const corporation = plan.corporation(miner.homeCorporationID);
      if (corporation?.specialty !== "mining") continue;
      if (request.typeID && !oreTargets.mayMineOre(orePolicy, corporation.factionID, request.typeID)) return fail("ORE_NOT_ALLOWED");
      if ((activeByFaction.get(corporation.factionID) || 0) >= maxExpeditionsPerFaction()) { limited = true; continue; }
      if (!supplied(miner) || (request.typeID && d.compatible?.(miner, request.typeID) === false)) continue;
      const systemIDs = (d.plan || permission.planAvoidingIncursion)(d.world, corporation.factionID, miner.currentSystemID, request.systemID, request.maxJumps, request.typeID);
      if (!systemIDs || (request.maxJumps && systemIDs.length - 1 > request.maxJumps)) continue;
      const selection = request.idle ? { escort: (escortsByLocation.get(`${corporation.factionID}:${miner.currentSystemID}`) || [])
        .find(f => custody.unreserved(f) && supplied(f)) } : selectEscort(miner, corporation.factionID);
      const escort = selection.escort;
      if (!escort) {
        escortReason = selection.reason;
        if (escortReason === "ESCORT_ROUTE_SEARCH_PENDING") break;
        continue;
      }
      // Preparing a site may seed and copy asteroid baselines. Do that only
      // after both ships are available, not once for every stranded miner.
      const site = d.site(request.systemID, request.typeID, true,
        occupied ? { pass: occupied, miner, nowMs: request.nowMs } : null);
      // The destination depends on the request, not the miner. Another hull
      // cannot make an absent or occupied site usable; avoid reseeding it.
      if (!site || (occupied ? !occupied.canUse(site, miner) :
        occupiedSites.has(`${site.systemID}:${site.anchorID}`))) break;
      const now = request.nowMs;
      const refit = d.prepareMiner?.(miner, now, request.missionID);
      if (refit && !refit.success) continue;
      const operation = { ownerID: request.missionID, revision: 1, status: "outbound", factionID: corporation.factionID,
        maxJumps: Math.min(32, Number(request.maxJumps) || 32),
        systemIDs, site, typeID: request.typeID, requestedUnits: request.requestedUnits, idle: request.idle === true || undefined,
        homeStationID: miner.operationalBaseStationID, minerHomeStationID: miner.operationalBaseStationID, startedAtMs: now,
        escortFlightID: escort.flightID, minerFlightID: miner.flightID, deliveredUnits: 0 };
      dropUndefinedKeys(operation);
      if (!request.idle) {
        operation.empireRequest = true;
        if (meeting.standby(escort) || miner.currentSystemID !== escort.currentSystemID || miner.operationalBaseStationID !== escort.operationalBaseStationID) {
          const result = rendezvous.start(miner, selection, operation, now);
          return result.success ? { success: true, data: { flightID: miner.flightID, relocating: true } } : fail(result.errorMsg);
        }
        operation.tripStartedAtMs = now;
      }
      miner.lowsecExpedition = operation;
      escort.lowsecExpedition = { ...operation, homeStationID: escort.operationalBaseStationID, site: { ...site } };
      const destination = { systemID: site.systemID, anchorID: site.anchorID };
      const escortResult = d.journeys.assign(escort.flightID, { ownerID: request.missionID, kind: "mining_escort", destination }, now);
      if (!escortResult.success) { delete miner.lowsecExpedition; delete escort.lowsecExpedition; continue; }
      const result = d.journeys.assign(miner.flightID, { ownerID: request.missionID, kind: "mining_expedition", destination }, now);
      if (!result.success) {
        d.journeys.returnHome(escort.flightID, request.missionID, now);
        escort.lowsecExpedition.status = "returning";
        delete miner.lowsecExpedition;
        continue;
      }
      d.mark(miner); d.mark(escort);
      occupied?.claim(miner, site, true);
      return { success: true, data: { flightID: miner.flightID, relocating: true } };
    }
    return fail(limited ? "EXPEDITION_LIMIT" : escortReason || "NO_SUPPLIED_MINER_AND_ESCORT");
  }

  // b30 item 1: every mine call goes through here. Any call can settle and empty an instanced site, so the
  // count tells the expedition gate's shared site look (siteGone) that its lists are stale.
  let mineCalls = 0;
  function mineStep(flight, site, now, done, context) {
    mineCalls += 1;
    return d.mine(flight, site, now, done, context);
  }

  function returnHome(flight, now, reason) {
    const op = flight.lowsecExpedition;
    if (!op || CLOSED.has(op.status)) return;
    if (isEscortFlight(flight) && d.escortMayDepart?.(d.state().flights[op.minerFlightID], flight) === false) return;
    if (meeting.waitingForEscort(flight)) {
      op.status = "cancelled"; op.returnReason = reason;
      flight.lastTransitionReason = `mining-meeting-released:${reason}`;
      d.mark(flight); return;
    }
    // T3d v3: an escort whose miner is going home calls this every pass. d.mark saves the flight
    // and all its pilots, so a call on an operation that is already returning marks only when it
    // changed one of the fields below - the only ones this function writes once returning (journey
    // changes mark themselves; the settlement and hop branches need status mining/outbound).
    const fields = () => `${op.status}|${op.returnReason}|${op.escortHomebound}|${op.lastError}`;
    const before = op.status === "returning" ? fields() : null;
    const markIfChanged = () => { if (before === null || fields() !== before) d.mark(flight); };
    // An off-grid settlement whose durable save has not landed keeps its frozen
    // request. Retrying it at the belt every tick held played wings there for
    // hours (#330), so the wing goes home and settles it at the dock instead.
    if (flight.family === "miner" && op.status === "mining" && !mineStep(flight, op.site, now, true, { returning: true })) {
      op.settleAtHome = true;
    }
    if (op.status === "outbound" && require("../../../_secondary/miningHopSettlement").settleAbandonedHop(flight, now)) d.mark(flight);
    if (isEscortFlight(flight) && op.empireRequest && op.rendezvousSystemIDs && !flight.missionJourney) {
      // An interrupted pairing can retain an escort row without its journey.
      // Rebuild only its recorded return, or release the failed assignment;
      // neither half of the pair may keep an owner forever.
      op.escortHomebound = true;
      const restored = d.journeys.assign(flight.flightID, { ownerID: op.ownerID, kind: "mining_escort",
        destination: { systemID: op.escortHomeSystemIDs?.at(-1) || op.rendezvousSystemIDs[0], anchorID: op.homeStationID } }, now);
      if (!restored.success) {
        op.status = "cancelled"; op.returnReason = reason; op.lastError = restored.errorMsg;
        d.mark(flight); return;
      }
    }
    if (flight.missionJourney) {
      let result;
      if (isEscortFlight(flight) && op.empireRequest && op.rendezvousSystemIDs) {
        const homeSystemID = op.systemIDs[0];
        // Completed trips free the escort at the VIP's home. A cancelled
        // meeting still returns its ships to their recorded original berth.
        op.escortHomebound = op.escortHomebound || op.tripStartedAtMs == null;
        result = op.escortHomebound ? d.journeys.returnHome(flight.flightID, op.ownerID, now)
          : d.journeys.divert(flight.flightID, op.ownerID,
            { systemID: homeSystemID, anchorID: op.minerHomeStationID }, now);
      } else result = d.journeys.returnHome(flight.flightID, op.ownerID, now);
      if (!result.success) { op.lastError = result.errorMsg; markIfChanged(); return; }
    }
    op.status = "returning"; op.returnReason = reason;
    markIfChanged();
  }

  function release(flightID, missionID, now) {
    const flight = d.state()?.flights[flightID];
    if (!flight?.lowsecExpedition || flight.lowsecExpedition.ownerID !== missionID) return false;
    if (CLOSED.has(flight.lowsecExpedition.status)) {
      delete flight.lowsecExpedition; d.mark(flight); return true;
    }
    returnHome(flight, now, "cancelled");
    const escort = d.state().flights[flight.lowsecExpedition.escortFlightID];
    // A miner whose return did not start keeps its escort; both retry on the next tick.
    if (flight.lowsecExpedition.status !== "returning" && !CLOSED.has(flight.lowsecExpedition.status)) return true;
    if (escort?.lowsecExpedition?.ownerID === missionID) returnHome(escort, now, "miner-returning");
    return true;
  }

  // T2 (b29 perf): one expedition pass may be cut into calls of at most budgetMs
  // (the host's slice left; Infinity = the whole pass in one call, as before).
  // Returns true while flights of this pass are still to be visited; the next call
  // with the same pass time continues at the cursor. Carried between calls: the
  // pass's [id, flight] list, the cursor and the flights object it came from.
  // Rebuilt per call: the belt pass, escort selectors and supply memo, which the
  // rest of the server may have changed in between. Every flight still gets the
  // pass's `now`, so a sliced pass writes the stamps a one-shot pass would.
  let lowsecJob = null;
  const clock = d.sliceClock || (() => performance.now());
  function tick(now, budgetMs = Infinity) {
    return d.beltDispatch ? d.beltDispatch.withPass(() => tickInPass(now, budgetMs)) : tickInPass(now, budgetMs);
  }
  // b30 item 1: an instanced site can expire or be emptied mid-work, which ends the work (the mine step looks
  // and settles it, #330). Every pass still looks, but the wings at one system and ore share one list per
  // call instead of one each, so an expiry is seen on the same pass as before. Any mine call since the
  // lists were read (mineStep: the main step, a return home, a settlement) may have emptied a site, so the
  // lists are dropped and the next gated wing looks again.
  function siteGone(op, liveSites) {
    const instanceID = op.site?.instanceID;
    if (!instanceID) return false;
    if (!d.liveSiteInstances) return true;   // no shared look: the mine step looks itself, as before
    if (liveSites.mineCalls !== mineCalls) { liveSites.clear(); liveSites.mineCalls = mineCalls; }
    const key = `${op.site.systemID}:${op.typeID}`;
    if (!liveSites.has(key)) liveSites.set(key, new Set(d.liveSiteInstances(op.site.systemID, op.typeID)));
    return !liveSites.get(key).has(instanceID);
  }
  function tickInPass(now, budgetMs = Infinity) {
    const all = d.state()?.flights || {};
    // Test and rollback only: EVEJS_LU_LOWSEC_MINE_GATE=0 hands every working wing to the mine step each pass, as before b30.
    const gateOn = process.env.EVEJS_LU_LOWSEC_MINE_GATE !== "0";
    // A replaced population or another pass time ends the open job; its unvisited
    // flights are visited by the pass that starts here.
    if (lowsecJob && (lowsecJob.flights !== all || lowsecJob.now !== now)) lowsecJob = null;
    const resumed = lowsecJob !== null;
    const entries = resumed ? lowsecJob.entries : Object.entries(all);
    const budgeted = Number.isFinite(budgetMs);
    const startedAt = budgeted ? clock() : 0;
    let index = resumed ? lowsecJob.cursor : 0, checkDue = false;
    lowsecJob = null;
    const rows = flights(), selectors = new Map(), supply = new Map(), liveSites = new Map();
    let plan = null;
    const selectEscort = (miner, factionID, typeID) => {
      if (!selectors.has(typeID)) {
        plan ||= territories.forAudit(territories.forState(d.state()).audit(), { snapshot: true });
        selectors.set(typeID, escortSearch.selector(rows, f => plan.corporation(f.homeCorporationID)?.factionID,
          f => { if (!supply.has(f)) supply.set(f, d.supplied(f)); return supply.get(f); }, now, typeID));
      }
      return selectors.get(typeID)(miner, factionID);
    };
    for (; index < entries.length; index++) {
      // The clock is read only after a flight that had an operation (most flights
      // stop at the first check below), and every call visits at least one of those.
      if (checkDue && clock() - startedAt >= budgetMs) {
        lowsecJob = { flights: all, now, entries, cursor: index };
        return true;
      }
      const [flightID, flight] = entries[index];
      // A flight removed or replaced since the call that listed it is not this pass's.
      if (resumed && all[flightID] !== flight) continue;
      const op = flight.lowsecExpedition;
      checkDue = budgeted && Boolean(op);
      // Nobody collects an idle expedition's report, so a closed one is released here.
      if (op && op.idle && CLOSED.has(op.status)) { delete flight.lowsecExpedition; d.mark(flight); continue; }
      if (!op || CLOSED.has(op.status)) continue;
      if (flight.family === "miner" && tp("livingUniverse.expeditions.recovery", () => rendezvous.followRecovery(flight, now))) continue;
      if (tp("livingUniverse.expeditions.resumeMining", () => d.resumeMining?.(flight, now))) continue;
      if (flight.capsuleerGroupRecovery) continue;
      if (meeting.releaseSupersededEscort(flight)) {
        d.stopDefending?.(op.ownerID); d.mark(flight); continue;
      }
      if (flight.family === "miner" && op.empireRequest && ["rendezvous", "forming"].includes(op.status)) {
        const escort = d.state().flights[op.escortFlightID];
        if (op.status === "forming" && escort && !CLOSED.has(escort.lowsecExpedition?.status)) tp("livingUniverse.expeditions.defend", () => d.defend?.(flight, escort, now));
        if (!isRequestMiner(flight)) release(flight.flightID, op.ownerID, now);
        else if (d.enabled && !d.enabled()) release(flight.flightID, op.ownerID, now);
        else if (op.cancelRequested || now - op.startedAtMs > 3 * 60 * 60_000) release(flight.flightID, op.ownerID, now);
        else tp("livingUniverse.expeditions.rendezvous", () => rendezvous.tick(flight, selectEscort, now));
        continue;
      }
      if (flight.family === "miner") {
        const escort = d.state().flights[op.escortFlightID];
        if (escort && !CLOSED.has(escort.lowsecExpedition?.status)) tp("livingUniverse.expeditions.defend", () => d.defend?.(flight, escort, now));
      }
      const j = flight.missionJourney;
      if (!j && flight.lastMissionJourney?.ownerID === op.ownerID) {
        if (flight.lastMissionJourney.status === "lost") {
          op.status = "lost"; d.clearCargo(flight);
        } else if (flight.lastMissionJourney.status === "returned") {
          if (op.settleAtHome && !tp("livingUniverse.expeditions.mine", () => mineStep(flight, op.site, now, true, { returning: true }))) { d.mark(flight); continue; }
          delete op.settleAtHome;
          if (flight.family !== "miner" || !d.holdUnits(flight)) op.status = "complete";
          else if (tp("livingUniverse.expeditions.deposit", () => d.deposit(flight, op.homeStationID, now))) {
            op.deliveredUnits = (flight.miningManifest?.ore || []).filter(r => !op.typeID || r.typeID === op.typeID)
              .reduce((sum, r) => sum + r.quantity, 0);
            // #330: the order releases the miner's copy, so the escort's copy carries the credit the Monitor shows.
            const escort = d.state().flights[op.escortFlightID];
            if (escort?.lowsecExpedition?.ownerID === op.ownerID) { escort.lowsecExpedition.deliveredUnits = op.deliveredUnits; d.mark(escort); }
            d.clearCargo(flight); op.status = "complete";
          }
        }
        if (CLOSED.has(op.status)) d.stopDefending?.(op.ownerID);
        d.mark(flight);
        continue;
      }
      if (isEscortFlight(flight)) {
        const miner = d.state().flights[op.minerFlightID];
        if (!miner || !miner.lowsecExpedition || miner.lowsecExpedition.ownerID !== op.ownerID ||
            ["returning", "complete", "lost", "cancelled"].includes(miner.lowsecExpedition.status)) {
          const done = !miner || miner.lowsecExpedition?.ownerID !== op.ownerID || CLOSED.has(miner.lowsecExpedition.status);
          if (!done || !tp("livingUniverse.expeditions.rendezvous", () => rendezvous.finishEscort(flight, now)))
            tp("livingUniverse.expeditions.returnHome", () => returnHome(flight, now, "miner-returning"));
        }
        continue;
      }
      if (op.status === "returning") continue;
      if (!(op.pirate ? [3, 4].includes(Number(flight.rung)) : (op.idle ? isTier3Miner : isRequestMiner)(flight))) { returnHome(flight, now, "miner-tier-not-allowed"); continue; }
      if (!op.pirate && d.enabled && !d.enabled()) { returnHome(flight, now, "missions-disabled"); continue; }
      const escort = d.state().flights[op.escortFlightID];
      if ((op.escortFlightID || !op.pirate) && (!escort || !escort.lowsecExpedition || escort.lowsecExpedition.status === "lost")) {
        returnHome(flight, now, "escort-lost"); continue;
      }
      if (op.cancelRequested) { returnHome(flight, now, "cancelled"); continue; }
      if (now - op.startedAtMs > 3 * 60 * 60_000) { release(flight.flightID, op.ownerID, now); continue; }
      // Hiding or flying back after a flight from an attacker earns nothing (owner decision 30 Oct 2026). The
      // journey keeps "arrived" while it shelters and re-flies; only the stage says it is at the belt again.
      if (op.status === "mining" && tp("livingUniverse.expeditions.accrualGate", () =>
        d.accrualPause?.gate(flight, now, { arrived: j?.status === "arrived" && j.stage === "holding" }))) continue;
      if (j?.status !== "arrived") continue;
      if (j.pending || Number(j.destination?.anchorID || op.site.anchorID) !== Number(op.site.anchorID)) continue;
      if (op.status === "rendezvous") continue;
      // T3d v3: a wing working at the belt passes here every tick; most passes change nothing
      // (off-grid mining accrues only when the work ends). d.mine sets work.unchanged on exactly that
      // pass (virtual, work not due, site live); every other pass is marked as before.
      const statusBefore = op.status, work = {};
      if (op.status === "outbound") {
        if (op.escortFlightID && escort?.missionJourney?.status !== "arrived") continue;
        op.status = "mining"; op.miningStartedAtMs = now;
        tp("livingUniverse.expeditions.beginMining", () => d.beginMining(flight, op.site, now));
        if (stopsAtOrder(d, op)) op.workDurationMs = d.orderWorkDurationMs?.(flight, op) || op.workDurationMs;
      }
      // The work time is the saved op.workDurationMs (order, hop and pirate-supply wings) or else d.workDurationMs;
      // both are read every pass as before, timed on their own.
      const done = tp("livingUniverse.expeditions.mine.duration", () =>
        now - op.miningStartedAtMs >= (op.workDurationMs || d.workDurationMs(flight)) || orderFilled(d, flight));
      // b30 item 1 (perf, 10k): an off-grid wing whose work is not due, whose order is not filled and whose
      // site is live leaves the mine step unchanged (route() is pure), so it is not called (13,500 calls/min
      // at 10k). On grid, capture stays per pass.
      if (statusBefore === "mining" && !done && !flight.materialized && !op.settleAtHome && gateOn &&
          !tp("livingUniverse.expeditions.mine.siteLook", () => siteGone(op, liveSites))) continue;
      if (tp("livingUniverse.expeditions.mine", () => mineStep(flight, op.site, now, done, work))) {
        op.status = "mined";
        tp("livingUniverse.expeditions.returnHome", () => {
          returnHome(flight, now, flight.miningManifest?.lastError || "hold-ready");
          const escort = d.state().flights[op.escortFlightID];
          if (escort) returnHome(escort, now, "miner-returning");
        });
      }
      if (!work.unchanged || op.status !== statusBefore) d.mark(flight);
    }
    return false;
  }
  // The job is per pass and in memory only: a restart starts the next pass whole.
  const tickPending = () => lowsecJob !== null;

  // Ore types this faction may mine, most valuable per m3 first. Empires never get deep ore.
  function idleOres(factionID, shelves) {
    const deep = deepTrips();
    const policy = require(path.join(__dirname, "../../../services/mining/lowsecResourcePolicy"));
    const value = require(path.join(__dirname, "livingMiningValue"));
    return [...Object.values(policy.FAMILIES).flatMap(family => family.typeIDs.filter(id => policy.isSpawnableOre(id))), ...policy.MOON_TYPE_IDS]
      .filter(id => oreTargets.mayMineOre(policy, factionID, id))
      // MINING-REACH r2 starvation bound (owner 6 Dec): an idle trip launches only for a shelf
      // the faction is actually missing, or for the owner's deep-ore lane. An untargeted ore is
      // not a missing shelf, so it no longer sends a wing away from high-sec duty.
      .filter(id => !shelves || shelves.has(id) || (deep && isDeepOre(id)))
      .filter(id => value.valuePerM3(id) > 0)
      .sort((a, b) => (deep ? Number(isDeepOre(b)) - Number(isDeepOre(a)) : 0) || Number((shelves?.get(b)?.factoryShortfall || 0) > 0) - Number((shelves?.get(a)?.factoryShortfall || 0) > 0) ||
        Number(shelves?.has(b) || false) - Number(shelves?.has(a) || false) ||
        value.valuePerM3(b) - value.valuePerM3(a) || a - b);
  }

  // Legal, reachable sites within IDLE_MAX_JUMPS of one docked system, most valuable ore first
  // and nearest first within an ore; a few are returned because a belt can turn out empty.
  const jumpsFor = typeID => deepTrips() && isDeepOre(typeID) ? IDLE_DEEP_MAX_JUMPS : IDLE_MAX_JUMPS;
  function idleTargets(factionID, fromSystemID, shelves, limit = 6) {
    const planFn = d.plan || permission.planAvoidingIncursion, found = [];
    for (const typeID of idleOres(factionID, shelves)) {
      const here = [];
      for (const systemID of d.systemsForOre(typeID)) {
        // Danger map: an idle expedition never starts into a system red for its faction.
        if (dangerMap.isRed(factionID, systemID)) continue;
        const maxJumps = jumpsFor(typeID);
        const path = planFn(d.world, factionID, fromSystemID, systemID, maxJumps, typeID);
        if (path && path.length - 1 <= maxJumps) here.push({ systemID, typeID, jumps: path.length - 1, maxJumps,
          requestedUnits: shelves?.get(typeID)?.shortage || 0 });
      }
      here.sort((a, b) => a.jumps - b.jumps || a.systemID - b.systemID);
      found.push(...here);
      if (found.length >= limit) break;
    }
    return found.slice(0, limit);
  }

  // At most one idle expedition per faction, evaluated at most once per interval per faction.
  // Returns how many were launched; the reason a faction did not launch is in idleReport().
  function launchIdle(now) {
    if (d.enabled && !d.enabled()) return 0;
    firstIdleCheckAtMs ??= now;
    let launched = 0;
    let shelvesByFaction = null;
    for (const factionID of IDLE_FACTION_IDS) {
      if (now < (nextIdleAtMs.get(factionID) || 0)) continue;
      nextIdleAtMs.set(factionID, now + IDLE_EVALUATE_INTERVAL_MS);
      const why = reason => {
        idleStatus.set(factionID, { reason, atMs: now });
        const row = idleLog.get(factionID) || { sinceMs: now, checks: 0, launched: 0, rareLaunched: 0 };
        row.checks++;
        if (reason === "launched") { row.launched++; row.rareLaunched += deepStarted.get(factionID) || 0; deepStarted.delete(factionID); }
        idleLog.set(factionID, row);
        if (now - row.sinceMs >= IDLE_REPORT_LOG_MS) {
          logLine(`[IdleExpedition] faction=${factionID} last10min: checks=${row.checks} launched=${row.launched} deepOreTrips=${row.rareLaunched} lastReason=${reason}`);
          idleLog.set(factionID, { sinceMs: now, checks: 0, launched: 0, rareLaunched: 0 });
        }
      };
      if (now - firstIdleCheckAtMs < IDLE_REQUEST_QUIET_MS) { why("warming-up"); continue; }
      if (now - (lastRequestAtMs.get(factionID) || -Infinity) < IDLE_REQUEST_QUIET_MS) { why("request-pending"); continue; }
      const rows = flights();
      const plan = territories.forAudit(territories.forState(d.state()).audit(), { snapshot: true });
      let active = 0, idleActive = 0;
      const escortSystems = new Set(), minerSystems = new Set();
      for (const flight of rows) {
        const corporation = plan.corporation(flight.homeCorporationID);
        if (corporation?.factionID !== factionID) continue;
        if (isTier3Miner(flight) && corporation.specialty === "mining") releaseSettledManifest(flight);
        const op = flight.lowsecExpedition;
        if (flight.family === "miner" && op && !CLOSED.has(op.status)) { active++; if (op.idle) idleActive++; }
        if (isEscortFlight(flight) && flight.phase === "docked" && !flight.materialized && custody.unreserved(flight)) {
          escortSystems.add(flight.currentSystemID);
        }
        if (isTier3Miner(flight) && corporation.specialty === "mining" && flight.phase === "docked" && !flight.materialized &&
            custody.unreserved(flight) && !d.holdUnits(flight)) minerSystems.add(flight.currentSystemID);
      }
      if (idleActive >= idleExpeditionsPerFaction()) { why("idle-expedition-active"); continue; }
      if (active >= maxExpeditionsPerFaction()) { why("faction-limit"); continue; }
      const origins = [...minerSystems].filter(id => escortSystems.has(id)).sort((a, b) => a - b).slice(0, 8);
      if (!origins.length) { why("no-idle-miner-and-escort"); continue; }
      // One synchronous dispatch shares the stock view across all origins.
      // The next dispatch sees arrivals, claims and changing recipe requests.
      if (d.reserveShortfalls && !shelvesByFaction) {
        shelvesByFaction = new Map();
        for (const row of d.reserveShortfalls()) {
          if (!shelvesByFaction.has(row.factionID)) shelvesByFaction.set(row.factionID, new Map());
          shelvesByFaction.get(row.factionID).set(row.oreTypeID, row);
        }
      }
      const shelves = shelvesByFaction && (shelvesByFaction.get(factionID) || new Map());
      let result = null, lastTypeID = null;
      for (const origin of origins) {
        // The target list must be at least as long as the idle cap: a cap of eight needs
        // eight usable sites, not the six a four-trip faction ever used.
        for (const target of idleTargets(factionID, origin, shelves, Math.max(6, idleExpeditionsPerFaction() + 2))) {
          result = claim({ missionID: `idle:${factionID}:${now}`, systemID: target.systemID, typeID: target.typeID,
            requestedUnits: target.requestedUnits, factionID, maxJumps: target.maxJumps || IDLE_MAX_JUMPS, idle: true, nowMs: now });
          if (result.success) { lastTypeID = target.typeID; break; }
        }
        if (result?.success) break;
      }
      if (result?.success) {
        launched++;
        if (isDeepOre(lastTypeID)) deepStarted.set(factionID, (deepStarted.get(factionID) || 0) + 1);
        why("launched");
      }
      else why(result ? result.errorMsg : "no-legal-belt-within-5-jumps");
    }
    return launched;
  }

  // Crew cancellation freezes the same window as an ordinary return. A refused
  // durable settlement travels home with the wing and retries only at its berth.
  function cancelForRecovery(flight, row, now) {
    const op = flight.lowsecExpedition;
    if (flight.family !== "miner" || op?.status !== "mining" || op.crewCancelID === row.id) return;
    if (!mineStep(flight, op.site, row.startedAtMs || now, true, { returning: true })) op.settleAtHome = true;
    op.crewCancelID = row.id;
    d.mark(flight);
  }
  function settleRecoveryAtHome(flight, now) {
    const op = flight.lowsecExpedition;
    if (flight.family !== "miner" || !op?.settleAtHome) return true;
    if (!mineStep(flight, op.site, now, true, { returning: true })) { d.mark(flight); return false; }
    delete op.settleAtHome;
    d.mark(flight);
    return true;
  }

  function idleReport(factionID) { return idleStatus.get(Number(factionID)) || null; }

  function report(flightID) {
    const f = d.state()?.flights[flightID], op = f?.lowsecExpedition;
    if (!op || f.family !== "miner") return null;
    const holdUnits = d.holdUnits(f);
    return { success: true, data: { flightID, missionID: op.ownerID,
      oreTripActive: require("../../../_secondary/miningMissions/oreTripOwnership").expeditionTripActive(f, holdUnits),
      relocating: op.status === "outbound" ||
      Boolean(op.empireRequest && ["rendezvous", "forming"].includes(op.status)),
      mining: op.status === "mining", returning: op.status === "returning",
      delivered: op.status === "complete" || Boolean(op.empireRequest && op.status === "cancelled"), deliveredUnits: op.deliveredUnits,
      blocker: op.returnReason || op.lastError || null,
      deliveryID: op.status === "complete" ? op.ownerID + ":" + op.startedAtMs : null,
      beltEmpty: op.status === "complete" && !op.deliveredUnits,
      lost: op.status === "lost", holdUnits } };
  }
  return { claim, release, tick, tickPending, report, launchIdle, idleReport, cancelForRecovery, settleRecoveryAtHome };
}

module.exports = { createExpeditions, orderFilled, stopsAtOrder, isTier3Miner, isRequestMiner, isEscortFlight, IDLE_MAX_JUMPS, IDLE_DEEP_MAX_JUMPS, IDLE_REQUEST_QUIET_MS, maxExpeditionsPerFaction, idleExpeditionsPerFaction, IDLE_EXPEDITIONS_DEFAULT, IDLE_EXPEDITIONS_MAX };
