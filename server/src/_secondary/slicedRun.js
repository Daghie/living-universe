"use strict";

// #578 (TickGap): runs a generator ("steps") in time slices. Each `yield` in the generator is a place it may pause; this driver runs it
// until `budgetMs` of game-thread time is spent, then lets the event loop (the 100 ms tick, sockets) run, then continues. A sync caller
// just drains the generator and gets the exact value the plain function always returned.
//
// Resolves with `{ value, turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases, cpuMs }` (`maxTurnPhases`: the pause-point names that slowest turn ran through): `maxTurnMs` is the longest single hold of the thread (wall time of one turn; a turn
// has no await inside, so it is one uninterrupted task), the number that matters; `maxTurnCpuMs` is the main thread's CPU time spent during that same turn
// (user + system; its own GC share is included), so a wall time far above it means the thread was waiting (the OS ran something else, or a GC thread held it), not computing.

function drain(steps) {
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
}

// `phase: [kind, detail]` (LU JOB M3, 20 Nov 2026): every turn is also a `kind:detail` phase in the performance capture
// (mainThreadBlockLedger), so a 10k run can tell these slices from other gaps between ticks.
function runSliced(steps, { budgetMs = 8, schedule = setImmediate, now = () => performance.now(), phase = null } = {}) {
  return new Promise((resolve, reject) => {
    let turns = 0, maxTurnMs = 0, maxTurnCpuMs = 0, cpuMs = 0, maxTurnPhases = [];
    // This thread's CPU (process.cpuUsage() is process-wide: GC helper and libuv threads would add to it); older Nodes fall back to the process figure.
    const cpuNow = () => { const u = typeof process.threadCpuUsage === "function" ? process.threadCpuUsage() : process.cpuUsage(); return (u.user + u.system) / 1000; };
    const ledger = Array.isArray(phase) ? require("../utils/mainThreadBlockLedger") : null;
    const runTurn = () => {
      try {
        const started = now(), cpuStarted = cpuNow();
        const phases = [];
        turns += 1;
        for (;;) {
          const step = steps.next();
          if (step.done) {
            const spent = now() - started;
            cpuMs += spent;
            if (spent > maxTurnMs) { maxTurnMs = spent; maxTurnCpuMs = cpuNow() - cpuStarted; maxTurnPhases = phases; }
            resolve({ value: step.value, turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases, cpuMs });
            return;
          }
          if (phases.length < 8 && !phases.includes(step.value)) phases.push(step.value);   // the pause points this turn ran up to: where a slow one spent its time
          if (now() - started >= budgetMs) break;
        }
        const spent = now() - started;
        cpuMs += spent;
        if (spent > maxTurnMs) { maxTurnMs = spent; maxTurnCpuMs = cpuNow() - cpuStarted; maxTurnPhases = phases; }
        schedule(turn);
      } catch (error) {
        reject(error);
      }
    };
    const turn = ledger ? () => ledger.measurePhase(phase[0], phase[1], runTurn) : runTurn;
    schedule(turn);
  });
}

module.exports = { runSliced, drain };
