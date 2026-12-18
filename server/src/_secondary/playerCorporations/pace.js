"use strict";

// Keeps LU Corp's long work in short slices of the server's main thread.
//
// The server runs on one thread: a pass that settles every member, a planner
// refresh of a large corp or an explorer that hacks four sites held it for
// seconds on a lived-in world, and nothing else (players, the scheduler, the
// NPC engine) ran meanwhile. Work that may run long calls `await pace()`
// between its steps; pace yields to the event loop once the current slice has
// run budgetMs, and costs nothing otherwise.
//
// A slice starts at the first pace() call after the thread was last free: a
// reset is queued (setImmediate), so it runs as soon as the thread gets back
// to the event loop, whoever gave it back. One shared pacer therefore measures
// the real slice across every caller in it.
//
// The budget is shared, also between callers that yielded: they wait in one
// line and are resumed one per turn of the event loop, so several of them
// (a pass, a refresh, an explorer) never run their budgets back to back in
// one turn.
//
// After `await pace()` anything read before it may be stale: the caller
// re-reads what it acts on (a member, a can, whether a player arrived).
//
// The budget is a duration, so it reads performance.now(), never the world
// clock (docs/LU-DEVELOPMENT.md, "World time").

const SLICE_BUDGET_MS = 50;

const defaultNow = () => performance.now();
const defaultDefer = (fn) => setImmediate(fn);

// options: { budgetMs, now() -> ms, defer(fn) } (tests inject now and defer).
function createPacer(options = {}) {
  const budgetMs = Number.isFinite(Number(options.budgetMs)) ? Math.max(0, Number(options.budgetMs)) : SLICE_BUDGET_MS;
  const now = typeof options.now === "function" ? options.now : defaultNow;
  const defer = typeof options.defer === "function" ? options.defer : defaultDefer;
  let sliceStart = null;
  let yields = 0;
  // Callers that yielded, in order; one is resumed per turn.
  const waiting = [];
  let turnQueued = false;

  function begin() {
    sliceStart = now();
    defer(() => { sliceStart = null; });
  }

  function queueTurn() {
    if (turnQueued) return;
    turnQueued = true;
    defer(turn);
  }

  // One turn of the event loop: the next caller in line gets the slice.
  function turn() {
    turnQueued = false;
    const next = waiting.shift();
    if (!next) return;
    if (sliceStart === null) begin();
    next();
    if (waiting.length) queueTurn();
  }

  // Resolves true when it yielded, false when the slice still had time.
  async function pace() {
    if (sliceStart === null) {
      begin();
      return false;
    }
    if (now() - sliceStart < budgetMs) return false;
    yields += 1;
    await new Promise((resolve) => {
      waiting.push(resolve);
      queueTurn();
    });
    return true;
  }

  pace.yields = () => yields;
  pace.waiting = () => waiting.length;
  return pace;
}

// LU Corp's one pacer: every caller shares the slice it measures.
const pace = createPacer();

module.exports = { SLICE_BUDGET_MS, createPacer, pace };
