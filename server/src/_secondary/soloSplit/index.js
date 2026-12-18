"use strict";

// Solo split for existing worlds (owner Q-SOLO = C, 18 Nov 2026): the per-tick controller.
//
// A factory with explicit dependencies (the services/industrialHirelings shape). The runtime
// passes in its own checks and index upkeep; this file owns the cursor, the per-cell counters,
// the per-tick budget and the Monitor block. It never walks the whole world on a tick: one walk
// at its first tick, after a reconcile and every REBUILD_MS as a drift guard.
//
// Design: internal-docs/reviewers/population/DESIGN-solo-split-existing-worlds-20261118.md.

const planner = require("./planner");

const MAX_VISITS_PER_TICK = 8;
const MAX_GATE_CALLS_PER_TICK = 4;
const MAX_MERGE_GROUP_SCAN = 12;
const REBUILD_MS = 30 * 60_000;
// A flight the runtime gate (the economy audit, review M2) refused is not asked again for this long.
const NEGATIVE_GATE_MS = 60_000;
const DEFAULT_MAX_PER_PULSE = 2;
// Run evidence (SS-5, SS-11): the last TICK_SAMPLES tick durations, and up to WATCH_SOLOS split solos looked
// at WATCH_PER_TICK a tick until each is seen at work (departed, or holding a job, journey or manifest).
const TICK_SAMPLES = 240;
const WATCH_SOLOS = 500;
const WATCH_PER_TICK = 20;

function createSoloSplit(d) {
  for (const name of ["getState", "config", "runtimeBlockers", "onApplied", "log"]) {
    if (!d || typeof d[name] !== (name === "log" ? "object" : "function")) {
      throw new Error(`createSoloSplit: missing dependency ${name}`);
    }
  }
  const now = typeof d.now === "function" ? d.now : () => Date.now();
  const pirateFactionIDs = d.pirateFactionIDs || [];
  let built = false;
  let rebuildRequested = false;
  let lastRebuildAtMs = 0;
  let paused = null;
  let pausedWarnedAtMs = -Infinity;
  let candidates = [];
  let cursor = 0;
  let nextFlightNumber = 1;
  let floor = { percent: 0, belowGenesis: false };
  let loggedFloor = "";
  let lastConfigPercent = NaN;
  const cells = new Map();
  const mergeGroups = new Map();
  const blocked = new Map();
  const refusedUntil = new Map();
  // flightID -> { mark }: rows a change touched, held from work until their save is durable (review M1).
  // The mark is read on the NEXT tick, after the population finalize has staged the rows: a mark read
  // earlier could be passed by an unrelated save that does not hold them. Later is only slower.
  const pending = new Map();
  const metrics = { fullWalks: 0, visits: 0, gateCalls: 0, splits: 0, merges: 0, lastTick: null, lastChangeAtMs: 0,
    splitSolosWorked: 0, indexBuildsInTicks: 0 };
  // SS-11: ordinary ticks and full-walk ticks (boot, drift guard, a requested or percent rebuild) apart.
  const tickMs = [];
  const walkMs = [];
  const allMs = [];   // both, as before the split (the dry-run figure)
  // #596 step 1 (Reviewer 4): which part of a slow tick costs. gateTickMs = steady ticks that called the runtime gate (a
  // subset of tickMs, which stays the SS-11 figure); per tick that did the work: gate time, apply time, economy index
  // builds and their time; GC pauses that landed inside a tick (attributed when the observer reports them).
  const gateTickMs = [];
  // Coordinator ruling (19 Nov): the 5 ms steady limit is for ordinary ticks; a gate tick is judged like a walk (25 ms).
  const ordinaryTickMs = [];
  const gatePhaseMs = [];
  const applyPhaseMs = [];
  const indexBuildMsInTicks = [];
  const tickWindows = [];   // { start, end, gcMs } for the last TICK_SAMPLES ticks
  const phase = { tick: null };
  const pushSample = (list, value) => {
    list.push(value);
    if (list.length > TICK_SAMPLES) list.shift();
  };
  let gcObserver = null;
  if (d.observeGc === true) {
    try {
      const { PerformanceObserver } = require("perf_hooks");
      gcObserver = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const end = entry.startTime + entry.duration;
          for (let index = tickWindows.length - 1; index >= 0; index -= 1) {
            const window = tickWindows[index];
            if (window.end < entry.startTime) break;
            const overlap = Math.min(window.end, end) - Math.max(window.start, entry.startTime);
            if (overlap > 0) window.gcMs += overlap;
          }
        }
      });
      gcObserver.observe({ entryTypes: ["gc"] });
    } catch (_error) {
      gcObserver = null;
    }
  }
  const watchedSolos = new Set();
  const clock = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  const cellKey = (flight, role) => `${Number(flight.homeFactionID)}:${role}`;
  const actorsOf = (state, flight) => (flight.actorIDs || []).map(id => state.actors?.[id]);

  function addToMergeGroup(flight) {
    const key = planner.mergeGroupKey(flight);
    if (!mergeGroups.has(key)) mergeGroups.set(key, new Set());
    mergeGroups.get(key).add(flight.flightID);
  }
  function removeFromMergeGroup(flight) {
    mergeGroups.get(planner.mergeGroupKey(flight))?.delete(flight.flightID);
  }

  function rebuild(state, nowMs, reason) {
    metrics.fullWalks += 1;
    cells.clear();
    mergeGroups.clear();
    // b29 tidy: drop refusals that no longer matter (expired, or the flight left by a route other than a solo merge:
    // the population retirement, a deleted row). O(refusedUntil) <= O(live flights) inside the walk this function is.
    for (const [flightID, until] of refusedUntil) if (!(until > nowMs) || !state.flights?.[flightID]) refusedUntil.delete(flightID);
    const ranked = [];
    let top = 0;
    for (const flight of Object.values(state.flights || {})) {
      top = Math.max(top, planner.trailingNumber(flight.flightID));
      const actors = actorsOf(state, flight);
      const shape = planner.wingShape(flight, actors, { pirateFactionIDs });
      if (!shape) continue;
      const key = cellKey(flight, shape.role);
      if (!cells.has(key)) cells.set(key, { factionID: Number(flight.homeFactionID), role: shape.role,
        wingSize: shape.wingSize, eligiblePilots: 0, soloPilots: 0 });
      const cell = cells.get(key);
      cell.eligiblePilots += flight.actorIDs.length;
      if (shape.solo) {
        cell.soloPilots += 1;
        addToMergeGroup(flight);
        ranked.push({ id: flight.flightID, rank: Number.MAX_SAFE_INTEGER });
      } else {
        const rank = planner.splitRank(flight, actors, { pirateFactionIDs });
        if (rank !== null) ranked.push({ id: flight.flightID, rank });
      }
    }
    for (const flightID of state.retiredFlightIDs || []) top = Math.max(top, planner.trailingNumber(flightID));
    nextFlightNumber = Math.max(nextFlightNumber, top + 1);
    ranked.sort((a, b) => a.rank - b.rank || String(a.id).localeCompare(String(b.id)));
    candidates = ranked.map(row => row.id);
    cursor = 0;
    const config = d.config();
    lastConfigPercent = Number(config.percent);
    floor = planner.mergeFloorPercent({
      configPercent: config.percent,
      explicit: typeof d.percentExplicit === "function" ? d.percentExplicit() === true : false,
      genesisPercent: Number(state.soloPilotPercent) || 0,
    });
    const floorLine = `${Number(state.soloPilotPercent) || 0}:${floor.percent}`;
    if (floor.belowGenesis && config.enabled && loggedFloor !== floorLine) {
      d.log.warn(`[LivingUniverse] solo split: world genesis ${Number(state.soloPilotPercent) || 0}%, ` +
        `config ${floor.percent}%: merging toward ${floor.percent}%`);
    }
    loggedFloor = floorLine;
    lastRebuildAtMs = nowMs;
    rebuildRequested = false;
    if (!built) {
      // A mark found at boot was read from disk, so its save is durable.
      for (const flight of Object.values(state.flights || {})) {
        if (flight.soloSplitHeld === undefined) continue;
        delete flight.soloSplitHeld;
        if (typeof d.markDirty === "function") d.markDirty(flight.flightID);
      }
    }
    if (!built) {
      built = true;
      const problems = planner.audit(state);
      if (!problems.length) {
        d.log.info(`[LivingUniverse] solo split: boot audit clean (${Object.keys(state.flights || {}).length} flights, ` +
          `${Object.keys(state.actors || {}).length} pilots)`);
      }
      if (problems.length) {
        paused = `boot-audit:${problems[0]}`;
        d.log.warn(`[LivingUniverse] solo split paused: ${problems.length} actor/flight mismatch(es), first ` +
          `${problems.slice(0, 5).join(", ")}. Nothing was changed.`);
      }
    }
    void reason;
  }

  function targetFor(cell, percent) {
    return planner.targetSolos(cell.eligiblePilots, cell.wingSize, percent);
  }

  // Cheap row checks first; the runtime gate (which walks economy tables) only for a flight that
  // passed them, at most maxGateCalls times a tick, and not again for NEGATIVE_GATE_MS after a refusal.
  function gate(state, flight, actors, nowMs, budget) {
    let reasons = planner.rowBlockers(flight, actors, { nowMs, retirements: state.retirements,
      ...(typeof d.berthStationID === "function" ? { berthStationID: d.berthStationID(flight) } : {}) });
    if (!reasons.length) {
      if ((refusedUntil.get(flight.flightID) || 0) > nowMs) return ["runtime-refused-recently"];
      if (budget.gateCalls >= budget.maxGateCalls) return null;
      budget.gateCalls += 1;
      metrics.gateCalls += 1;
      const gateStartedAt = clock();
      try {
        reasons = d.runtimeBlockers(flight, actors, budget.context) || [];
      } finally {
        if (phase.tick) phase.tick.gateMs += clock() - gateStartedAt;
      }
      if (reasons.length) refusedUntil.set(flight.flightID, nowMs + NEGATIVE_GATE_MS);
      else refusedUntil.delete(flight.flightID);
    }
    for (const reason of new Set(reasons)) {
      const name = String(reason).split(":").slice(0, 2).join(":");
      blocked.set(name, (blocked.get(name) || 0) + 1);
    }
    return reasons;
  }

  // Design 4.3 (review nit 3): a throw inside the apply leaves the change half done. Every row the plan
  // names is saved as memory has it, the module pauses until a restart (whose boot audit checks custody)
  // and it says so. Returns null.
  function applyFailed(state, plan, error) {
    const message = String(error && error.message || error).split(":")[0];
    paused = `apply-failed:${message}`;
    const flightIDs = [plan.parentFlightID, plan.kept && plan.kept.flightID, ...(plan.newFlights || []).map(row => row.flightID),
      ...(plan.deletedFlightIDs || [])].filter(Boolean);
    const touched = { flightIDs: [...new Set(flightIDs)], actorIDs: (plan.actorMoves || []).map(move => move.actorID),
      deletedFlights: [] };
    // Held like any changed row (M1) and released once durable: releaseDurable runs while paused too.
    if (typeof d.journalMark === "function" && d.journalMark() !== null) {
      for (const flightID of touched.flightIDs) {
        if (!state.flights[flightID]) continue;
        state.flights[flightID].soloSplitHeld = true;
        pending.set(flightID, { mark: null });
      }
    }
    try {
      d.onApplied(touched, plan);
    } catch (_markError) {
      for (const flightID of touched.flightIDs) if (typeof d.markDirty === "function") d.markDirty(flightID);
    }
    d.log.warn(`[LivingUniverse] solo split PAUSED: a ${plan.kind} failed half way (${String(error && error.message || error)}); ` +
      `rows ${touched.flightIDs.join(",")} saved as they are. Restart to resume (the boot audit checks custody).`);
    return null;
  }

  function applied(state, plan, nowMs) {
    const applyStartedAt = clock();
    try {
      return appliedInner(state, plan, nowMs);
    } finally {
      if (phase.tick) phase.tick.applyMs += clock() - applyStartedAt;
    }
  }
  function appliedInner(state, plan, nowMs) {
    let touched;
    try {
      touched = planner.applyPlan(state, plan);
    } catch (error) {
      return applyFailed(state, plan, error);
    }
    if (typeof d.journalMark === "function" && d.journalMark() !== null) {
      for (const flightID of touched.flightIDs) {
        const row = state.flights[flightID];
        if (!row) continue;
        row.soloSplitHeld = true;
        pending.set(flightID, { mark: null });
      }
    }
    for (const row of touched.deletedFlights) refusedUntil.delete(row.flightID);
    d.onApplied(touched, plan);
    metrics.lastChangeAtMs = nowMs;
    return touched;
  }

  function trySplit(state, flight, actors, cell, nowMs, budget) {
    if (planner.splitRank(flight, actors, { pirateFactionIDs }) === null) return false;
    const reasons = gate(state, flight, actors, nowMs, budget);
    if (!reasons || reasons.length) return false;
    const plan = planner.buildSplit(flight, actors, { nextFlightNumber, nowMs });
    nextFlightNumber += plan.newFlights.length;
    if (!applied(state, plan, nowMs)) return false;
    cell.soloPilots += actors.length;
    for (const id of [flight.flightID, ...plan.newFlights.map(row => row.flightID)]) {
      const row = state.flights[id];
      addToMergeGroup(row);
      if (id !== flight.flightID) candidates.push(id);
      if (watchedSolos.size < WATCH_SOLOS) watchedSolos.add(id);
    }
    metrics.splits += 1;
    // gate=clear: logged only after every row check and the runtime gate passed (SS-6).
    d.log.info(`[LivingUniverse] solo split ${flight.flightID} -> ${actors.length} solos at ${flight.operationalBaseStationID} ` +
      `gate=clear ids=${[flight.flightID, ...plan.newFlights.map(row => row.flightID)].join(",")}`);
    return true;
  }

  function tryMerge(state, flight, cell, nowMs, budget) {
    const members = [...(mergeGroups.get(planner.mergeGroupKey(flight)) || [])]
      .map(id => state.flights[id]).filter(Boolean).slice(0, MAX_MERGE_GROUP_SCAN);
    if (members.length < cell.wingSize) return false;
    budget.maxGateCalls = Math.max(budget.maxGateCalls, budget.gateCalls + cell.wingSize);
    const quiet = [];
    for (const member of [flight, ...members.filter(m => m !== flight)]) {
      if (quiet.length >= cell.wingSize + 2) break;
      const reasons = gate(state, member, actorsOf(state, member), nowMs, budget);
      if (!reasons) break;
      if (!reasons.length) quiet.push(member);
    }
    const sets = planner.mergeSets(quiet, { wingSize: cell.wingSize });
    const set = sets.find(candidate => candidate.includes(flight)) || sets[0];
    if (!set) return false;
    let plan;
    try {
      // Pure: a refusal here (no spawn group big enough for the wing) has changed nothing.
      plan = planner.buildMerge(set, id => state.actors[id], { groupEntries: d.groupEntries, wingGroupFor: d.wingGroupFor });
    } catch (error) {
      const reason = String(error && error.message || "merge-refused").split(":")[0].toLowerCase();
      blocked.set(reason, (blocked.get(reason) || 0) + 1);
      return false;
    }
    for (const row of set) removeFromMergeGroup(row);
    if (!applied(state, plan, nowMs)) return false;
    cell.soloPilots -= set.length;
    metrics.merges += 1;
    for (const row of set) watchedSolos.delete(row.flightID);
    d.log.info(`[LivingUniverse] solo merge ${set.map(row => row.flightID).join("+")} -> ${plan.kept.flightID} gate=clear`);
    return true;
  }

  // Clears the hold on rows whose save is now durable. O(pending), normally a handful.
  function releaseDurable(state) {
    if (!pending.size || typeof d.isDurable !== "function") return;
    for (const [flightID, entry] of pending) {
      if (entry.mark === null) {
        entry.mark = d.journalMark();
        continue;
      }
      if (!d.isDurable(entry.mark)) continue;
      pending.delete(flightID);
      const row = state.flights[flightID];
      if (row && row.soloSplitHeld === true) {
        delete row.soloSplitHeld;
        if (typeof d.markDirty === "function") d.markDirty(flightID);
      }
    }
  }

  // SS-5: a split solo seen at work. Looks at WATCH_PER_TICK watched rows a tick, so O(1).
  function watchSolos(state) {
    let looked = 0;
    for (const flightID of watchedSolos) {
      if (looked++ >= WATCH_PER_TICK) break;
      watchedSolos.delete(flightID);
      const row = state.flights[flightID];
      if (!row) continue;
      // The solo split's own hold is not work.
      const working = row.phase !== "docked" ||
        planner.BUSY_FIELDS.some(field => field !== "soloSplitHeld" && !planner.isEmpty(row[field]));
      if (working) metrics.splitSolosWorked += 1;
      else watchedSolos.add(flightID);          // back of the line
    }
  }

  function indexTotals() {
    try {
      const stats = typeof d.indexStats === "function" ? d.indexStats() : null;
      return stats ? { builds: Number(stats.totalBuilds) || 0, ms: Number(stats.totalBuildMs) || 0 } : null;
    } catch (_error) {
      return null;
    }
  }

  function tick(nowMs = now()) {
    const startedAt = clock();
    const walksBefore = metrics.fullWalks;
    const gateCallsBefore = metrics.gateCalls;
    const indexBefore = indexTotals();
    phase.tick = { gateMs: 0, applyMs: 0 };
    try {
      return tickInner(nowMs);
    } finally {
      const endedAt = clock();
      const elapsed = endedAt - startedAt;
      const walked = metrics.fullWalks > walksBefore;
      for (const samples of [walked ? walkMs : tickMs, allMs]) pushSample(samples, elapsed);
      if (!walked) pushSample(metrics.gateCalls > gateCallsBefore ? gateTickMs : ordinaryTickMs, elapsed);
      if (phase.tick.gateMs > 0) pushSample(gatePhaseMs, phase.tick.gateMs);
      if (phase.tick.applyMs > 0) pushSample(applyPhaseMs, phase.tick.applyMs);
      const indexAfter = indexBefore && indexTotals();
      if (indexAfter && indexAfter.builds > indexBefore.builds) {
        metrics.indexBuildsInTicks += indexAfter.builds - indexBefore.builds;
        pushSample(indexBuildMsInTicks, indexAfter.ms - indexBefore.ms);
      }
      if (gcObserver) pushSample(tickWindows, { start: startedAt, end: endedAt, gcMs: 0 });
      phase.tick = null;
    }
  }

  function timesOf(list) {
    if (!list.length) return null;
    const sorted = [...list].sort((a, b) => a - b);
    const at = fraction => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] * 100) / 100;
    return { samples: sorted.length, p50: at(0.5), p99: at(0.99), max: Math.round(sorted.at(-1) * 100) / 100 };
  }
  // SS-11 (rule: tickMs.steady.p99 < 5 ms, tickMs.walk.max < 100 ms; names as the Test Orchestrator's run
  // reads them): tickMs = every tick (the run-8 figure), .steady = ticks without a full walk, .walk = the walks.
  // #596 (coordinator ruling 19 Nov): .ordinary = steady ticks without a gate call (limit p99 < 5 ms), .gate = steady
  // ticks with one (limit max < 25 ms, like a walk); .steady stays both, as run 8 read it.
  function tickTimes() {
    const all = timesOf(allMs);
    if (!all) return null;
    const walk = timesOf(walkMs);
    return { ...all, steady: timesOf(tickMs), ordinary: timesOf(ordinaryTickMs), gate: timesOf(gateTickMs),
      walk: walk ? { count: walk.samples, p50: walk.p50, max: walk.max } : { count: 0, p50: null, max: null } };
  }
  // #596 step 1: the parts of the ticks that did work, and the GC pauses inside the last TICK_SAMPLES ticks.
  function phaseTimes() {
    const round = value => Math.round(value * 100) / 100;
    const hit = tickWindows.filter(window => window.gcMs > 0);
    const index = typeof d.indexStats === "function" ? (() => {
      try { return d.indexStats(); } catch (_error) { return null; }
    })() : null;
    return {
      gateMs: timesOf(gatePhaseMs),
      applyMs: timesOf(applyPhaseMs),
      indexBuildMsInTicks: timesOf(indexBuildMsInTicks),
      indexBuildsInTicks: metrics.indexBuildsInTicks,
      indexPatches: 0,   // step 2 (option A) not built (Reviewer 4: decide on these numbers)
      economyIndex: index ? { totalBuilds: index.totalBuilds ?? null, maxBuildMs: index.maxBuildMs ?? null,
        lastBuildMs: index.lastBuildMs ?? null, lastBuildJobs: index.lastBuildJobs ?? null,
        lastBuildRows: index.lastBuildRows ?? null } : null,
      gcInTicks: gcObserver ? { ticks: tickWindows.length, ticksHit: hit.length,
        totalMs: round(hit.reduce((sum, window) => sum + window.gcMs, 0)),
        maxMs: round(Math.max(0, ...hit.map(window => window.gcMs))) } : null,
    };
  }

  function tickInner(nowMs) {
    const config = d.config();
    const result = { visits: 0, gateCalls: 0, changes: 0, skipped: null };
    metrics.lastTick = result;
    if (!config.enabled) { result.skipped = "disabled"; return result; }
    const state = d.getState();
    if (!state || !state.flights) { result.skipped = "no-state"; return result; }
    // A changed percent re-reads whether it is written in the config (Q1 ruling), so it rebuilds.
    // The periodic drift-guard walk is the tick's work (SS-11): a tick never pays the walk and the
    // economy audit together. A first, requested or percent rebuild still works on the same tick.
    const drift = built && !rebuildRequested && Number(config.percent) === lastConfigPercent &&
      nowMs - lastRebuildAtMs >= REBUILD_MS;
    if (!built || rebuildRequested || drift || Number(config.percent) !== lastConfigPercent) rebuild(state, nowMs, "tick");
    // Before the pause check: rows held by earlier changes are released once durable even while paused.
    releaseDurable(state);
    watchSolos(state);
    if (paused) {
      // Loud while it lasts (review N3): once an hour; it resumes only after a restart with a clean audit.
      if (nowMs - pausedWarnedAtMs >= 3_600_000) {
        pausedWarnedAtMs = nowMs;
        d.log.warn(`[LivingUniverse] solo split is PAUSED (${paused}); no wing is split or merged until a restart with a clean audit.`);
      }
      result.skipped = paused;
      return result;
    }
    if (drift && !paused) { result.skipped = "drift-rebuild"; return result; }
    const percent = floor.percent;
    const maxChanges = Math.min(10, Math.max(1, Math.trunc(Number(config.maxPerPulse) || DEFAULT_MAX_PER_PULSE)));
    // One context per tick for the runtime gate: what it builds for one flight (encounter set, economy index handle)
    // serves every gate call of the tick (#596 step 1).
    const budget = { gateCalls: 0, maxGateCalls: MAX_GATE_CALLS_PER_TICK, context: {} };
    const needsWork = [...cells.values()].some(cell =>
      planner.direction({ solos: cell.soloPilots, target: targetFor(cell, percent), wingSize: cell.wingSize }) !== "hold");
    if (!needsWork || !candidates.length) return result;
    while (result.visits < MAX_VISITS_PER_TICK && result.changes < maxChanges && candidates.length) {
      if (cursor >= candidates.length) cursor = 0;
      const flightID = candidates[cursor];
      result.visits += 1;
      metrics.visits += 1;
      const flight = state.flights[flightID];
      if (!flight) { candidates.splice(cursor, 1); continue; }
      cursor += 1;
      const actors = actorsOf(state, flight);
      const shape = planner.wingShape(flight, actors, { pirateFactionIDs });
      if (!shape) continue;
      const cell = cells.get(cellKey(flight, shape.role));
      if (!cell) continue;
      const want = planner.direction({ solos: cell.soloPilots, target: targetFor(cell, percent), wingSize: cell.wingSize });
      let changed = false;
      if (want === "split" && !shape.solo) changed = trySplit(state, flight, actors, cell, nowMs, budget);
      else if (want === "merge" && shape.solo) changed = tryMerge(state, flight, cell, nowMs, budget);
      if (changed) result.changes += 1;
      if (paused) { result.skipped = paused; break; }
      if (budget.gateCalls >= budget.maxGateCalls) break;
    }
    result.gateCalls = budget.gateCalls;
    return result;
  }

  function getStatus() {
    const state = d.getState();
    const config = d.config();
    const percent = floor.percent;
    const roles = {};
    const factions = [];
    for (const cell of cells.values()) {
      const target = targetFor(cell, percent);
      const row = roles[cell.role] ||= { eligiblePilots: 0, soloPilots: 0, targetSolos: 0 };
      row.eligiblePilots += cell.eligiblePilots;
      row.soloPilots += cell.soloPilots;
      row.targetSolos += target;
      factions.push({ factionID: cell.factionID, role: cell.role, eligiblePilots: cell.eligiblePilots,
        soloPilots: cell.soloPilots, targetSolos: target,
        direction: planner.direction({ solos: cell.soloPilots, target, wingSize: cell.wingSize }) });
    }
    for (const row of Object.values(roles)) {
      row.sharePercent = row.eligiblePilots ? Math.round((row.soloPilots * 1000) / row.eligiblePilots) / 10 : 0;
    }
    return {
      enabled: config.enabled === true,
      paused,
      targetPercent: percent,
      genesisPercent: Number(state?.soloPilotPercent) || 0,
      belowGenesis: floor.belowGenesis,
      roles,
      factions: factions.sort((a, b) => a.factionID - b.factionID || a.role.localeCompare(b.role)),
      splits: metrics.splits,
      merges: metrics.merges,
      waiting: factions.filter(row => row.direction !== "hold").length,
      blocked: [...blocked.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([reason, count]) => ({ reason, count })),
      lastChangeAtMs: metrics.lastChangeAtMs,
      pendingDurable: pending.size,
      work: { fullWalks: metrics.fullWalks, visits: metrics.visits, gateCalls: metrics.gateCalls, refusedHeld: refusedUntil.size,
        tickMs: tickTimes(), phases: phaseTimes() },
      splitSolosWatched: watchedSolos.size,
      splitSolosWorked: metrics.splitSolosWorked,
    };
  }

  return {
    tick,
    getStatus,
    requestRebuild() { rebuildRequested = true; },
    // Review fix 1: the population pass calls this while the switch is OFF (the module no longer ticks), so
    // rows held by the last changes are still released once their save is durable. O(pending).
    releasePending() {
      if (pending.size) releaseDurable(d.getState());
      return pending.size;
    },
    get paused() { return paused; },
    // Stops the GC observer (a replaced runtime state makes a new controller).
    dispose() {
      if (gcObserver) gcObserver.disconnect();
      gcObserver = null;
    },
  };
}

module.exports = {
  createSoloSplit,
  MAX_VISITS_PER_TICK,
  MAX_GATE_CALLS_PER_TICK,
  REBUILD_MS,
};
