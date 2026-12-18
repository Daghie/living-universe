"use strict";

// b22 A1b (#393): the incremental half of the Monitor's universe status.
//
// A status walk is expensive for one reason: it re-asks "what is this pilot doing,
// and may it work?" for every one of 5,000 pilots (the role-work contract, which
// audits the pilot's legal operating base and reads the economy evidence), and it
// rebuilds the economy evidence index it asks against. Almost none of that
// changes between two reads. This memo keeps each pilot's answer and re-asks only
// for pilots whose actor row or flight was touched since, plus a time-sliced
// share of the rest when the evidence index is refreshed.
//
// What it is NOT: a second copy of the rules. The memo never decides anything; it
// stores the result of the caller's `compute()` and decides only whether that
// result may be reused. A result is reused while
//   - the pilot's actor version and its flight's version are unchanged. The
//     runtime bumps them from the same choke points that mark rows dirty for
//     persistence (markActorDirty / markFlightDirty), so a change that is saved is
//     a change that invalidates;
//   - the planned `legallyBased` input of its cell is unchanged;
//   - it was computed under the current evidence epoch, or the slice budget for
//     re-evaluating stale entries is spent (then the previous answer is served and
//     counted as `stale`, and the next read continues where this one stopped).
// The evidence index itself is rebuilt at most once per `evidenceTtlMs`.
//
// `verify` mode (the operator's `?verify=1`) bypasses every reuse rule, so a
// drift between the memo and the world is a measured number, not a belief.

const DEFAULT_EVIDENCE_TTL_MS = 120_000;
const DEFAULT_SLICE_MAX = 200;
// A pilot never evaluated before is filled faster than a stale one is refreshed,
// so a restart reaches a full census in a few reads; the time budget still binds.
const DEFAULT_COLD_MAX = 1_000;
const DEFAULT_SLICE_BUDGET_MS = 5;

function hrNowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function createStatusMemo(options = {}) {
  const evidenceTtlMs = Math.max(0, Number.isFinite(options.evidenceTtlMs)
    ? options.evidenceTtlMs : DEFAULT_EVIDENCE_TTL_MS);
  const sliceMax = Math.max(1, Math.trunc(Number.isFinite(options.sliceMax)
    ? options.sliceMax : DEFAULT_SLICE_MAX));
  const sliceBudgetMs = Math.max(0, Number.isFinite(options.sliceBudgetMs)
    ? options.sliceBudgetMs : DEFAULT_SLICE_BUDGET_MS);
  const coldMax = Math.max(1, Math.trunc(Number.isFinite(options.coldMax) ? options.coldMax : DEFAULT_COLD_MAX));
  const clock = typeof options.hrNow === "function" ? options.hrNow : hrNowMs;

  const actorVersions = new Map();
  const flightVersions = new Map();
  const entries = new Map();
  let ownerState = null;
  let evidence = null;
  let evidenceBuiltAtMs = -Infinity;
  let building = null;
  let epoch = 0;
  let pass = 0;
  let passStartMs = 0;
  let passRecomputed = 0;
  let passCold = 0;
  let passHits = 0;
  let passStale = 0;
  let passPending = 0;
  let passSeen = 0;
  let forceFull = false;
  // Per-pass overrides: a drain (verify) lifts the counts and uses its own time bound.
  let passSliceMax = sliceMax;
  let passColdMax = coldMax;
  let passBudgetMs = sliceBudgetMs;
  let reserveCold = true;
  let passExhausted = false;
  let lastPilotCount = 0;
  // Context the census leaves for the tick's warm slice: the planned legal-base flag
  // per role cell. The warm slice never decides anything the census does not.
  let plannedByCell = null;
  // Warm sweep (b22 A1b reopen): the tick evaluates cold pilots first, then stale ones,
  // then pilots touched since, and stops when nothing is left.
  const warm = { ids: null, cursor: 0, phase: "idle", epoch: -1, bank: 0, bankAtMs: 0, touchedActors: new Set(), touchedFlights: new Set(), sweeps: 0, rowsVisited: 0 };
  // Reuse rules apply but the slice budget does not: a runtime nobody ticks (a
  // reader, a test) has no later pass to finish the work, so one read completes it.
  let noBudget = false;
  const totals = { recomputed: 0, hits: 0, evidenceBuilds: 0, warmComputed: 0 };
  // LU T3c (20 Nov 2026): the evidence slice's budget is checked between generator steps, so one
  // long step overruns it (S10k: 628 ms against 5 ms). The longest single step and the part it
  // belonged to (the label the step yielded at its end; "rows" for an unlabelled row step).
  const evidenceSteps = { maxStepMs: 0, maxStepPart: "", overBudgetSteps: 0 };

  function bump(map, id) {
    const key = String(id || "");
    if (key) map.set(key, (map.get(key) || 0) + 1);
  }

  // A touched actor also touches its flight: the work result of a pilot reads its
  // crewmates (the lead, the miners), so a change to one invalidates all of them.
  function touchActor(actorID, flightID) {
    bump(actorVersions, actorID);
    if (flightID) bump(flightVersions, flightID);
    if (warm.phase !== "idle" || entries.size > 0) {
      if (actorID) warm.touchedActors.add(String(actorID));
      if (flightID) warm.touchedFlights.add(String(flightID));
    }
  }

  function touchFlight(flightID) {
    bump(flightVersions, flightID);
    if ((warm.phase !== "idle" || entries.size > 0) && flightID) warm.touchedFlights.add(String(flightID));
  }

  function reset() {
    actorVersions.clear();
    flightVersions.clear();
    entries.clear();
    evidence = null;
    building = null;
    evidenceBuiltAtMs = -Infinity;
    epoch += 1;
    warm.ids = null;
    warm.cursor = 0;
    warm.phase = "idle";
    warm.epoch = -1;
    warm.touchedActors.clear();
    warm.touchedFlights.clear();
  }

  // Builds the evidence index a slice at a time from the tick: `makeSteps` returns
  // a generator that yields between rows. Starts when the index is due, stops each
  // call after `budgetMs`, and swaps the finished index in (new epoch) when done.
  // Returns true on the call that completes a build.
  function advanceEvidence(makeSteps, nowMs, { ttlMs = evidenceTtlMs, budgetMs = 5 } = {}) {
    if (!building) {
      if (!evidenceDue(nowMs, ttlMs)) return false;
      building = makeSteps();
    }
    const startedAt = clock();
    for (;;) {
      const stepStartedAt = clock();
      const step = building.next();
      const stepMs = clock() - stepStartedAt;
      if (stepMs > budgetMs) evidenceSteps.overBudgetSteps += 1;
      if (stepMs > evidenceSteps.maxStepMs) {
        evidenceSteps.maxStepMs = stepMs;
        evidenceSteps.maxStepPart = step.done ? "done" : String(step.value || "rows");
      }
      if (step.done) {
        evidence = step.value;
        evidenceBuiltAtMs = nowMs;
        epoch += 1;
        totals.evidenceBuilds += 1;
        building = null;
        return true;
      }
      if (clock() - startedAt > budgetMs) return false;
    }
  }

  function evidenceDue(nowMs, ttlMs = evidenceTtlMs) {
    return !evidence || nowMs - evidenceBuiltAtMs >= ttlMs;
  }

  function invalidateEvidence() {
    evidenceBuiltAtMs = -Infinity;
  }

  // The economy evidence index, rebuilt at most once per TTL. A rebuild starts a
  // new epoch: every cached result is then eligible for (sliced) re-evaluation.
  function evidenceIndex(build, nowMs, { force = false, ttlMs = evidenceTtlMs, allowStale = false } = {}) {
    if (!force && evidence && (allowStale || nowMs - evidenceBuiltAtMs < ttlMs)) return evidence;
    evidence = build();
    evidenceBuiltAtMs = nowMs;
    epoch += 1;
    totals.evidenceBuilds += 1;
    return evidence;
  }

  // One census pass. A different `state` object (a reload, a resize, a reset)
  // empties the memo: versions counted against the old object mean nothing.
  function bind(state) {
    if (ownerState !== state) {
      ownerState = state;
      reset();
    }
  }

  function beginPass(state, { full = false, unbounded = false, drainMs = 0 } = {}) {
    bind(state);
    const draining = Number.isFinite(drainMs) && drainMs > 0;
    passSliceMax = draining ? Infinity : sliceMax;
    passColdMax = draining ? Infinity : coldMax;
    passBudgetMs = draining ? drainMs : sliceBudgetMs;
    reserveCold = !draining;
    passExhausted = false;
    pass += 1;
    passStartMs = 0;
    passRecomputed = 0;
    passCold = 0;
    passHits = 0;
    passStale = 0;
    passPending = 0;
    passSeen = 0;
    forceFull = full === true;
    noBudget = full === true || unbounded === true;
  }

  function budgetLeft(cold = false) {
    if (noBudget) return true;
    if (passExhausted) return false;
    if (cold ? passCold >= passColdMax : passRecomputed >= passSliceMax) return false;
    // Cold-reserved share (b22 A1b reopen): a stale refresh may spend at most half of
    // the read's count and time, so refreshing pilots that already have an answer can
    // never starve the pilots that have none (4,947 of 5,715 stayed unknown for hours).
    if (!cold && reserveCold) {
      if (passRecomputed >= Math.ceil(passSliceMax / 2)) return false;
      if (passStartMs !== 0 && clock() - passStartMs > passBudgetMs / 2) return false;
    }
    // The budget clock starts at the first pilot that needs work, not at the pass:
    // the census's own set-up before it must not eat the slice.
    if (passStartMs === 0) passStartMs = clock();
    // The clock is read every 16 recomputes: reading it per pilot would cost more
    // than the cheap pilots do.
    const done = passRecomputed + passCold;
    if (done > 0 && done % 16 === 0 && clock() - passStartMs > passBudgetMs) {
      passExhausted = true;
      return false;
    }
    return true;
  }

  // `fallback` is what a pilot reads as before it has ever been evaluated and the
  // slice budget is spent: the census's own "unknown" shape, supplied by the caller.
  function workResult(key, actorID, flightID, legallyBased, compute, fallback, fingerprint = "") {
    passSeen += 1;
    const av = actorVersions.get(String(actorID || "")) || 0;
    const fv = flightVersions.get(String(flightID || "")) || 0;
    const legal = legallyBased === true;
    const entry = entries.get(key);
    if (entry) {
      entry.seen = pass;
      const touched = entry.av !== av || entry.fv !== fv || entry.legal !== legal || entry.fp !== fingerprint;
      if (!forceFull && !touched && entry.epoch === epoch) {
        passHits += 1;
        return entry.result;
      }
      if (!budgetLeft()) {
        passStale += 1;
        return entry.result;
      }
    } else if (!budgetLeft(true)) {
      passPending += 1;
      return typeof fallback === "function" ? fallback() : fallback;
    }
    if (entry) passRecomputed += 1; else passCold += 1;
    totals.recomputed += 1;
    const result = compute();
    entries.set(key, { av, fv, legal, fp: fingerprint, epoch, result, seen: pass });
    return result;
  }


  // ---- warm sweep (b22 A1b reopen) ------------------------------------------------
  // The read budget (~0.5 ms/s at one telemetry read per 10 s) can never refresh 5,000+
  // pilots per evidence epoch (a full refresh is ~0.065 ms x pilots). So the tick owns
  // convergence: a time-boxed slice evaluates never-evaluated pilots first, then the
  // ones made stale by a new epoch, then pilots touched since, and does NOTHING once
  // none is left. `ctx` is the census's own view of how to ask the question:
  //   listIds()            snapshot of the actor ids, in table order
  //   inputsFor(id, index) null (not a census pilot) or { key, actorID, flightID, legal, fp, compute }
  //   crewOf(flightID)     actor ids of a touched flight
  const WARM_RATE_MS_PER_MS = 3 / 1000; // amortised ceiling: 3 ms of slice per second
  const WARM_BANK_MAX_MS = 2; // no hoarding: a quiet minute must not buy a 30 ms burst

  function isCurrent(entry, av, fv, legal, fp) {
    return entry && entry.av === av && entry.fv === fv && entry.legal === legal && entry.fp === fp && entry.epoch === epoch;
  }

  function warmStore(inputs) {
    const av = actorVersions.get(String(inputs.actorID || "")) || 0;
    const fv = flightVersions.get(String(inputs.flightID || "")) || 0;
    const legal = inputs.legal === true;
    const entry = entries.get(inputs.key);
    return { av, fv, legal, entry };
  }

  function warmSlice(ctx, { wallMs, budgetMs = 1, rateMsPerMs = WARM_RATE_MS_PER_MS, bankMaxMs = WARM_BANK_MAX_MS } = {}) {
    const result = { ran: false, computed: 0, ms: 0, phase: warm.phase, reason: "" };
    if (!evidence || building) { result.reason = "no-evidence"; return result; }
    if (warm.bankAtMs === 0) { warm.bankAtMs = wallMs; warm.bank = budgetMs; }
    warm.bank = Math.min(bankMaxMs, warm.bank + Math.max(0, wallMs - warm.bankAtMs) * rateMsPerMs);
    warm.bankAtMs = wallMs;
    if (warm.bank <= 0) { result.reason = "bank-empty"; return result; }
    if (warm.phase === "idle") {
      if (warm.epoch !== epoch || !warm.ids) {
        warm.ids = ctx.listIds();
        warm.cursor = 0;
        warm.phase = "cold";
        warm.sweeps += 1;
        warm.epoch = epoch;
        warm.touchedActors.clear();
        warm.touchedFlights.clear();
      } else if (warm.touchedActors.size > 0 || warm.touchedFlights.size > 0) {
        const ids = new Set(warm.touchedActors);
        for (const flightID of warm.touchedFlights) {
          for (const actorID of ctx.crewOf(flightID) || []) ids.add(String(actorID));
        }
        warm.touchedActors.clear();
        warm.touchedFlights.clear();
        warm.ids = [...ids];
        warm.cursor = 0;
        warm.phase = "touched";
      } else {
        result.reason = "converged";
        return result;
      }
    }
    result.ran = true;
    const limit = Math.min(budgetMs, warm.bank);
    const startedAt = clock();
    let spent = 0;
    let checked = 0;
    while (warm.phase !== "idle") {
      if (warm.cursor >= warm.ids.length) {
        if (warm.phase === "cold") { warm.phase = "stale"; warm.cursor = 0; continue; }
        warm.phase = "idle";
        break;
      }
      const index = warm.cursor;
      warm.cursor += 1;
      warm.rowsVisited += 1;
      const inputs = ctx.inputsFor(warm.ids[index], warm.phase === "touched" ? -1 : index);
      if (inputs) {
        const { av, fv, legal, entry } = warmStore(inputs);
        const skip = warm.phase === "cold" ? entry !== undefined : isCurrent(entry, av, fv, legal, inputs.fp);
        if (!skip) {
          totals.recomputed += 1;
          totals.warmComputed += 1;
          result.computed += 1;
          const computed = inputs.compute();
          entries.set(inputs.key, { av, fv, legal, fp: inputs.fp, epoch, result: computed, seen: pass });
        }
      }
      checked += 1;
      if (checked % 4 === 0) {
        spent = clock() - startedAt;
        if (spent >= limit) break;
      }
    }
    spent = clock() - startedAt;
    warm.bank -= spent;
    result.ms = spent;
    result.phase = warm.phase;
    return result;
  }

  function warmStatus() {
    return {
      phase: warm.phase,
      cursor: warm.cursor,
      total: warm.ids ? warm.ids.length : 0,
      touchedPending: warm.touchedActors.size + warm.touchedFlights.size,
      warmComputed: totals.warmComputed,
      sweeps: warm.sweeps,
      rowsVisited: warm.rowsVisited,
    };
  }

  function setContext(context) {
    plannedByCell = context && context.plannedByCell || null;
  }

  // Entries of pilots that left the world are dropped, but only when they are a
  // real share of the map: a sweep per pass would be the walk this exists to avoid.
  function endPass() {
    if (entries.size > passSeen * 1.25 + 64) {
      for (const [key, entry] of entries) {
        if (entry.seen !== pass) entries.delete(key);
      }
    }
    totals.hits += passHits;
    lastPilotCount = passSeen;
    return stats();
  }

  function stats() {
    return {
      tracked: entries.size,
      recomputed: passRecomputed + passCold,
      reused: passHits,
      stale: passStale,
      pending: passPending,
      evidenceEpoch: epoch,
      evidenceBuilds: totals.evidenceBuilds,
      evidenceMaxStepMs: Math.round(evidenceSteps.maxStepMs * 100) / 100,
      evidenceMaxStepPart: evidenceSteps.maxStepPart,
      evidenceOverBudgetSteps: evidenceSteps.overBudgetSteps,
    };
  }

  return {
    bind,
    touchActor,
    touchFlight,
    reset,
    invalidateEvidence,
    evidenceIndex,
    evidenceDue,
    advanceEvidence,
    get evidenceBuilding() { return building !== null; },
    get hasEvidence() { return evidence !== null; },
    beginPass,
    workResult,
    warmSlice,
    warmStatus,
    setContext,
    get plannedByCell() { return plannedByCell; },
    get evidence() { return evidence; },
    get pilotCount() { return lastPilotCount; },
    endPass,
    stats,
    get evidenceBuiltAtMs() { return evidenceBuiltAtMs; },
    get size() { return entries.size; },
  };
}

// Every census figure that differs between two statuses, as dotted paths. The
// compared set is what the Monitor draws from the work contract: the role cells,
// the status block and the manufacturer block. Memo bookkeeping is not part of
// the answer.
function flatten(value, prefix, out) {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) flatten(value[key], `${prefix}.${key}`, out);
  } else {
    out.set(prefix, value);
  }
  return out;
}

function censusProjection(status) {
  const census = status && status.populationCensus;
  return flatten({
    status: census && census.status,
    cells: census && census.roleCells,
    manufacturer: census && census.manufacturer,
  }, "census", new Map());
}

function diffCensus(left, right) {
  const a = censusProjection(left);
  const b = censusProjection(right);
  const differences = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(key) !== b.get(key)) differences.push({ path: key, served: a.get(key), full: b.get(key) });
  }
  return differences;
}

// The operator's drift check (?verify=1), in three separate numbers (Perf ruling,
// b22 A1b reopen):
//   pending  pilots with no answer yet in the status the Monitor was serving
//   stale    answers older than the current evidence epoch in that status
//   drift    differences between a memo brought current (drained, same evidence index)
//            and a full walk with every reuse rule bypassed -- a missed update hook
// Only drift is a failure. `read(mode)` returns a status: "served" (as the Monitor
// sees it), "drained" (the memo brought current under a time bound), "full".
function runVerify(read, extraDifferences = () => []) {
  const served = read("served");
  const servedMemo = memoOf(served);
  const drainedAt = hrNowMs();
  const drained = read("drained");
  const drainMs = hrNowMs() - drainedAt;
  const drainedMemo = memoOf(drained);
  const full = read("full");
  const differences = diffCensus(drained, full).concat(extraDifferences());
  return {
    drift: differences.length,
    differences: differences.slice(0, 20),
    pending: servedMemo.pending || 0,
    stale: servedMemo.stale || 0,
    drain: { ms: drainMs, pendingAfter: drainedMemo.pending || 0, staleAfter: drainedMemo.stale || 0 },
    complete: (drainedMemo.pending || 0) === 0 && (drainedMemo.stale || 0) === 0,
    memo: memoOf(full),
  };
}

function memoOf(status) {
  const work = status && status.populationCensus && status.populationCensus.work;
  return work && work.statusMemo || {};
}

// The evidence epoch for a world of this many pilots: a full refresh costs about
// 0.065 ms per pilot and the warm slice spends at most 3 ms per second, so the epoch
// is at least pilots x 0.065 / 3 seconds (20,000 pilots: ~434 s).
const PILOT_EVAL_COST_MS = 0.065;
const WARM_SKIP_AFTER_PASS_MS = 50;
function evidenceEpochMs(configuredMs, pilots) {
  return Math.max(configuredMs, Math.ceil((pilots || 0) * PILOT_EVAL_COST_MS / 3) * 1000);
}
// A tick that has already used more than half of its 100 ms gets no warm slice.
function shouldWarmTick(passElapsedMs) {
  return passElapsedMs <= WARM_SKIP_AFTER_PASS_MS;
}

module.exports = {
  diffCensus,
  evidenceEpochMs,
  shouldWarmTick,
  runVerify,
  DEFAULT_EVIDENCE_TTL_MS,
  DEFAULT_SLICE_BUDGET_MS,
  DEFAULT_SLICE_MAX,
  createStatusMemo,
};
