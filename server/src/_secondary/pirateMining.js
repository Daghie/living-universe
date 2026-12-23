"use strict";

const closed = op => !op || ["complete", "lost", "cancelled"].includes(op.status);
const rendezvous = require("./pirateMiningRendezvous");
const diagnostics = require("./pirateMiningDiagnostics");
const { performance } = require("perf_hooks");

// L14 / #274 (PLAN-perf-scale 19 Nov 2026): one pirate mining pass may cut its launch
// attempts into time slices. A cut pass keeps its plan (supply targets, ice priority,
// diagnostics) and the miners it has not reached yet; dispatch.resume() runs the next
// slice about a second later (livingModules/pirateMiningSlices.js) on fresh flights,
// claims and surveys. The first boot pass surveyed and seeded every chosen belt in one
// tick (1.4-2.2 s freezes at 5k). d.sliceMs() absent or 0 = one unbounded pass.
// How long an open pass may keep its plan (review N6, coordinator 19 Nov). It scales with the work
// left: at 10 ms a second the big boot pass needs minutes of slices and should finish, not be
// re-planned. Limit = 1.5 x (slices so far + slices still expected) x the slice cadence, at least
// 60 s (the old planning interval) and at most 10 min. Past it the pass rolls over: its trip report
// is written and a fresh pass (new plan) starts with the wings it had not reached first.
const MIN_PASS_AGE_MS = 60_000, MAX_PASS_AGE_MS = 10 * 60_000;
function passAgeLimitMs(job) {
  const pass = job.pass, perSlice = Math.max(1, pass.attempts / pass.slices);
  const perWing = pass.wingsDone > 0 ? pass.attempts / pass.wingsDone : 1;
  const slicesLeft = Math.ceil(job.remaining.size * perWing / perSlice);
  const cadenceMs = pass.slices > 1 ? Math.max(1_000, (job.lastSliceAtMs - job.startedAtMs) / (pass.slices - 1)) : 1_000;
  return Math.min(MAX_PASS_AGE_MS, Math.max(MIN_PASS_AGE_MS, 1.5 * (pass.slices + slicesLeft) * cadenceMs));
}
const { routeEntersBlocked } = require("./livingIncursionAvoid");

function createPirateMining(d) {
  const beltDispatch = d.beltDispatch || require("./miningBeltDispatch").createMiningBeltDispatch({});
  let nextSupplyAtMs = 0;
  // The open (cut) pass, and whether a full pass came due while it was open.
  let job = null, fullDue = false;
  const clock = d.clock || (() => performance.now());
  // T2 (b29 perf, measure only): names the parts of a pass in a tick profile; untimed, one call.
  const profile = d.profile || ((_label, run) => run());
  const metrics = { passes: 0, slices: 0, cutSlices: 0, droppedPasses: 0, rolledPasses: 0, launches: 0,
    maxSliceMs: 0, lastPass: null };
  function dispatch(nowMs) {
    const first = settle(nowMs);
    if (!job) { fullDue = false; return run(nowMs, null, first); }
    // A full pass waits for the open one to finish, then starts on the next resume.
    fullDue = true;
    if (nowMs > job.lastSliceAtMs) run(nowMs, job);
  }
  function resume(nowMs) {
    const first = settle(nowMs);
    if (job) { if (nowMs > job.lastSliceAtMs) run(nowMs, job); return true; }
    if (!fullDue && !first) return false;
    fullDue = false;
    run(nowMs, null, first);
    return true;
  }
  // Ends an open pass that can no longer continue. A replaced population drops it; an old plan
  // rolls it over: the report is written and the wings it had not reached are returned, to go first.
  function settle(nowMs) {
    if (!job) return null;
    if (job.flights !== d.state()?.flights || nowMs < job.startedAtMs) {
      job = null; metrics.droppedPasses += 1; return null;
    }
    if (nowMs - job.startedAtMs <= passAgeLimitMs(job)) return null;
    const { remaining, reporting, supplyTargets, pass } = job;
    job = null; metrics.rolledPasses += 1;
    metrics.lastPass = { ...pass, finishedAtMs: nowMs, rolledOver: true };
    reporting.finish({ work: supplyTargets.work });
    return remaining;
  }
  function run(nowMs, open, first = null) {
    const sliceMs = Math.max(0, Number(d.sliceMs?.()) || 0);
    const sliceStartedAt = clock();
    let attemptsThisSlice = 0, cut = null, launches = 0;
    // Checked before a launch attempt; the first attempt of a slice always runs (progress).
    const spent = () => sliceMs > 0 && attemptsThisSlice > 0 && clock() - sliceStartedAt >= sliceMs;
    const state = d.state(), rows = Object.values(state?.flights || {});
    const fresh = !open;
    // Candidates each wing has already tried in this pass: a wing cut mid-list resumes with the
    // rest, as one whole pass would never try a candidate twice (no repeated attempt or report).
    const tried = fresh ? new Map() : open.tried;
    const candidateWindows = fresh ? new Map() : open.candidateWindows;
    const reporting = fresh ? diagnostics.createDispatchDiagnostics(state, nowMs) : open.reporting;
    const B = diagnostics.BLOCKERS;
    const occupied = profile("pirateMining.beltIndex", () => beltDispatch.createPass(rows)), escorts = new Map(), supplyEscorts = [], active = new Map();
    const supplyChecks = new Map(), holdChecks = new Map();
    let icePriority = null;
    const checkSupply = d.supplied.createPass?.() || d.supplied;
    const supplied = flight => {
      if (!supplyChecks.has(flight)) supplyChecks.set(flight, checkSupply.call(d, flight));
      return supplyChecks.get(flight);
    };
    profile("pirateMining.scan", () => { for (const flight of rows) {
      // Releases, rendezvous resumes and the trip report belong to the pass, not each slice.
      if (fresh) {
        d.releaseOrdinaryOrder?.(flight, nowMs);
        reporting.observe(flight);
      }
      const op = flight.lowsecExpedition;
      if (flight.pirateMiningEscort && ready(flight)) {
        const key = `${flight.homeCorporationID}:${flight.currentSystemID}`;
        if (!escorts.has(key)) escorts.set(key, []);
        escorts.get(key).push(flight);
      }
      if (flight.family === "miner" && (op?.supply || op?.proactive) && (!closed(op) || flight.miningManifest?.depositStatus === "pending")) {
        active.set(flight.homeFactionID, (active.get(flight.homeFactionID) || 0) + 1);
        if (fresh) rendezvous.resumeRendezvous(flight, d, nowMs);
      }
      const escortRole = flight.family === "escort" || flight.family === "convoy" &&
        (flight.coverageRole === "escort" || flight.roleSequence?.length && flight.roleSequence.every(role => role === "escort"));
      if (!flight.pirateMiningEscort && escortRole && ready(flight)) {
        supplyEscorts.push(flight);
      }
    } });
    // Share current positive/negative surveys while keeping #279 site claims.
    const areas = new Map(), surveys = new Map();
    function ready(flight) {
      return flight.phase === "docked" && !flight.materialized && !flight.missionJourney &&
        !icePriority?.has(flight.flightID) &&
        !flight.missionID && !flight.encounterID && !flight.freightJobID && !flight.dutyRelocation &&
        !flight.retirementOperationID && !flight.knownSpaceIceExpedition &&
        !(flight.replacementDemandIDs || []).length && closed(flight.lowsecExpedition) && !held(flight);
    }
    function held(flight) {
      if (!holdChecks.has(flight)) holdChecks.set(flight, d.holdUnits(flight));
      return holdChecks.get(flight);
    }
    icePriority = fresh ? profile("pirateMining.icePriority", () => d.prioritizeIce?.(rows, nowMs)) || null : open.icePriority;
    const planDue = fresh ? d.supplyTargets && nowMs >= nextSupplyAtMs : open.planDue;
    const supplyTargets = !fresh ? open.supplyTargets : planDue
      ? profile("pirateMining.supplyTargets", () => d.supplyTargets(rows.filter(f => f.pirateMining && ready(f)), nowMs, active, occupied)) : new Map();
    if (fresh && planDue) {
      nextSupplyAtMs = nowMs + 60_000;
    }
    const selectEscort = rendezvous.createEscortSelector(d, ready, supplied, supplyEscorts);
    if (fresh) for (const row of supplyTargets.attempts || []) reporting.attempt(row.miner, row.proactive, row.blocker);
    const hasDemand = miner => (supplyTargets.get(`${miner.homeCorporationID}:${miner.currentSystemID}`) ||
      supplyTargets.get(miner.homeCorporationID) || []).some(row => !row.proactive);
    const miners = rows.filter(flight => flight.pirateMining).sort((a, b) => Number(hasDemand(b)) - Number(hasDemand(a)) ||
      (active.get(a.homeFactionID) || 0) - (active.get(b.homeFactionID) || 0));
    const reached = open ? miners.filter(miner => open.remaining.has(miner.flightID))
      : first ? [...miners.filter(miner => first.has(miner.flightID)), ...miners.filter(miner => !first.has(miner.flightID))]
        : miners;
    // T2 item C (b29 perf): the plan of a fresh pass (the scan, ice priority, the
    // belt index and, once a minute, the supply targets) is not an attempt and was
    // never in the budget; at 10k the 15 s call held 28 ms (p50) / 224 ms (max). If
    // the plan alone spent the slice, this slice stops before its first attempt
    // and the next slice (about a second later) starts launching with the plan kept.
    const planSpent = fresh && sliceMs > 0 && clock() - sliceStartedAt >= sliceMs;
    miners: for (let index = 0; index < reached.length; index++) {
      const miner = reached[index];
      const targets = supplyTargets.get(`${miner.homeCorporationID}:${miner.currentSystemID}`) ||
        supplyTargets.get(miner.homeCorporationID) || [];
      if (!miner.pirateMining || !ready(miner) || ![3, 4].includes(Number(miner.rung)) ||
          (miner.miningManifest && !["delivered", "credited", "empty", "lost"].includes(miner.miningManifest.depositStatus))) continue;
      if (!supplied(miner)) {
        for (const proactive of new Set(targets.map(row => Boolean(row.proactive)))) {
          reporting.attempt(miner, proactive, B.CREW);
        }
        continue;
      }
      const moon = miner.pirateMining.resource === "moon";
      // A wing docking between planning passes has not had its shortages
      // checked. Keep it home until that pass can offer supply before fallback.
      // Owner, 14 Oct 2026: eligible crews launch without trip-count caps.
      if (!moon && d.supplyTargets && !planDue) continue;
      let escort = moon ? (escorts.get(`${miner.homeCorporationID}:${miner.currentSystemID}`) || [])
        .find(f => ready(f) && supplied(f)) : null;
      if (moon && !escort) continue;
      const key = `${miner.homeCorporationID}:${miner.currentSystemID}:${moon}`;
      if (!areas.has(key)) areas.set(key, d.destinations(miner, moon));
      // #510: a candidate whose road enters a live Incursion is skipped up front (before the 8-candidate window).
      const clear = candidate => !routeEntersBlocked(candidate.systemIDs?.length ? candidate.systemIDs
        : [miner.currentSystemID, candidate.systemID]);
      const domestic = areas.get(key).filter(clear)
        .sort((a, b) => (miner.pirateMining.visits?.[a.systemID] || 0) -
          (miner.pirateMining.visits?.[b.systemID] || 0) || a.systemID - b.systemID);
      const supply = !moon ? targets.filter(clear) : [];
      // Eight targeted attempts plus eight domestic fallbacks. A missing escort
      // or depleted supply site must not strand otherwise ready home miners.
      const saved = candidateWindows.get(miner.flightID);
      // Visits made this pass can reorder the domestic list. Keep the cut wing's
      // original window, while still checking current route blocks.
      const candidates = saved?.area === key
        ? saved.candidates.filter(clear) : [...supply.slice(0, 8), ...domestic.slice(0, 8)];
      for (const candidate of candidates) {
        const triedKey = `${supply.includes(candidate) ? "supply" : "home"}:${candidate.systemID}:` +
          `${candidate.typeID || 0}:${Boolean(candidate.homeBackup)}`;
        if (tried.get(miner.flightID)?.has(triedKey)) continue;
        // Out of slice time: this wing and every wing after it continue in the next slice.
        if (spent() || planSpent && attemptsThisSlice === 0) {
          cut = reached.slice(index);
          candidateWindows.set(miner.flightID, { area: key, candidates });
          break miners;
        }
        attemptsThisSlice++;
        if (!tried.has(miner.flightID)) tried.set(miner.flightID, new Set());
        tried.get(miner.flightID).add(triedKey);
        const supplying = supply.includes(candidate);
        if (supplying && candidate.requiresEscort !== false) {
          escort = selectEscort(miner);
          if (!escort) { reporting.attempt(miner, candidate.proactive, B.ESCORT, candidate); continue; }
        } else if (!moon) escort = null;
        miner.pirateMining.visits ||= {};
        miner.pirateMining.visits[candidate.systemID] = nowMs;
        d.mark(miner);
        const surveyKey = `${candidate.systemID}:${moon}:${candidate.typeID || 0}:${Boolean(candidate.homeBackup)}`;
        const selection = { pass: occupied, miner, nowMs,
          ...(supplying ? { homeBackup: Boolean(candidate.homeBackup) } : {}) };
        const cached = surveys.get(surveyKey);
        // Claims can occupy a positive answer within this pass. Reselect a
        // different free belt/site instead of hiding it behind that answer.
        const repeat = cached && !occupied.canUse(cached, miner, true);
        const site = surveys.has(surveyKey) && !repeat ? cached
          : profile("pirateMining.site", () => d.site(candidate.systemID, moon, candidate.typeID, selection));
        if (site || !selection.reason) surveys.set(surveyKey, site);
        if (!site) {
          if (supplying) reporting.attempt(miner, candidate.proactive,
            selection.reason === "occupied" ? B.OCCUPIED : B.SITE, candidate);
          continue;
        }
        if (!occupied.canUse(site, miner, true)) {
          if (supplying) reporting.attempt(miner, candidate.proactive, B.OCCUPIED, candidate);
          continue;
        }
        const ownerID = `pirate-mining:${miner.flightID}:${nowMs}`;
        const refit = d.prepareMiner?.(miner, nowMs, ownerID);
        if (refit && !refit.success) {
          miner.pirateMining.lastError = refit.errorMsg; d.mark(miner); continue;
        }
        const op = { ownerID, revision: 1, pirate: true, status: "outbound", startedAtMs: nowMs,
          factionID: miner.homeFactionID, systemIDs: candidate.systemIDs, site, typeID: site.typeID || 0,
          proactive: supplying && candidate.proactive || undefined, supply: supplying || undefined,
          requestedUnits: candidate.requestedUnits || 0,
          homeStationID: miner.operationalBaseStationID, minerFlightID: miner.flightID,
          escortFlightID: escort?.flightID || null, deliveredUnits: 0 };
        // T3d v3: no undefined keys (the store's JSON copy would never compare equal; see livingLowsecExpeditions dropUndefinedKeys).
        for (const key of Object.keys(op)) if (op[key] === undefined) delete op[key];
        if (supplying) op.workDurationMs = Math.min(30 * 60_000,
          Math.max(1, d.supplyWorkDuration?.(miner, candidate) || 30 * 60_000));
        const meeting = supplying && escort && escort.currentSystemID !== miner.currentSystemID;
        if (meeting) {
          op.status = "rendezvous";
          op.rendezvousStationID = miner.operationalBaseStationID;
        }
        miner.lowsecExpedition = op;
        if (escort) escort.lowsecExpedition = { ...op, homeStationID: escort.operationalBaseStationID,
          ...(meeting ? { rendezvousSystemIDs: selectEscort.path(escort, miner) } : {}) };
        const destination = meeting
          ? { systemID: miner.currentSystemID, anchorID: miner.operationalBaseStationID }
          : { systemID: site.systemID, anchorID: site.anchorID };
        if (escort && !d.journeys.assign(escort.flightID, { ownerID, kind: "mining_escort", destination }, nowMs).success) {
          if (supplying) reporting.attempt(miner, candidate.proactive, B.CLAIM, candidate);
          delete miner.lowsecExpedition; delete escort.lowsecExpedition; break;
        }
        if (escort && supplying) selectEscort.claim(escort);
        // A delivered manifest is history, not current cargo custody. Journey
        // claims reject any manifest, so release this settled one before the
        // claim and preserve it if another reservation wins in the meantime.
        const settledManifest = miner.miningManifest;
        miner.miningManifest = null;
        let assigned;
        try {
          assigned = d.journeys.assign(miner.flightID, { ownerID, kind: "mining_expedition", destination }, nowMs);
        } catch (error) {
          miner.miningManifest = settledManifest;
          throw error;
        }
        if (!assigned.success) {
          if (supplying) reporting.attempt(miner, candidate.proactive, B.CLAIM, candidate);
          miner.miningManifest = settledManifest;
          miner.pirateMining.lastError = assigned.errorMsg;
          delete miner.lowsecExpedition;
          d.mark(miner);
          if (escort) {
            d.journeys.returnHome(escort.flightID, ownerID, nowMs);
            escort.lowsecExpedition.status = "returning";
            d.mark(escort);
          }
          break;
        }
        miner.pirateMining.lastError = null;
        miner.pirateMining.visits = Object.fromEntries([...areas.get(key), ...supply].map(row =>
          [row.systemID, row.systemID === site.systemID ? nowMs : miner.pirateMining.visits?.[row.systemID] || 0]));
        occupied.claim(miner, { ...site, typeID: op.typeID });
        launches++;
        if (supplying) {
          reporting.attempt(miner, candidate.proactive, null, candidate);
          reporting.observe(miner);
          active.set(miner.homeFactionID, (active.get(miner.homeFactionID) || 0) + 1);
        }
        d.mark(miner);
        if (escort) d.mark(escort);
        break;
      }
      candidateWindows.delete(miner.flightID);
    }
    const sliceMsSpent = clock() - sliceStartedAt;
    metrics.slices += 1; metrics.launches += launches;
    metrics.maxSliceMs = Math.max(metrics.maxSliceMs, sliceMsSpent);
    if (fresh) metrics.passes += 1;
    const pass = fresh ? { startedAtMs: nowMs, slices: 0, launches: 0, ms: 0, attempts: 0, wingsDone: 0 } : open.pass;
    pass.slices += 1; pass.launches += launches; pass.ms += sliceMsSpent;
    pass.attempts += attemptsThisSlice; pass.wingsDone += reached.length - (cut ? cut.length : 0);
    if (cut) {
      metrics.cutSlices += 1;
      job = { flights: state?.flights, startedAtMs: fresh ? nowMs : open.startedAtMs, lastSliceAtMs: nowMs, reporting, icePriority,
        planDue, supplyTargets, remaining: new Set(cut.map(miner => miner.flightID)), candidateWindows, tried, pass };
    } else {
      job = null;
      metrics.lastPass = { ...pass, finishedAtMs: nowMs };
      reporting.finish({ work: supplyTargets.work });
    }
    d.markMeta?.();
  }
  return Object.assign(dispatch, { resume, pending: () => Boolean(job) || fullDue,
    metrics: () => ({ ...metrics, lastPass: metrics.lastPass && { ...metrics.lastPass }, open: Boolean(job) }) });
}

module.exports = { createPirateMining };
