"use strict";

// b22 B1 #269 (late attackers), unit rows. Spec: internal-docs/reviewers/combat-logic/SPEC-b22-B1-269-285-20261109.md
//   R1  H1 one tick: an overdue encounter attacker runs on the NEXT due-flight pass.
//   R2  H2 real window: the arrival deadline follows the journey's own ETA and progress, with a cap at 2x.
// The #285 rows live in livingB22PirateTargets.test.js.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const { createLivingUniverseRuntime } = require(path.join(AMBIENT, "livingUniverseRuntime"));
const world = require("./helpers/livingWorld");

const SYSTEM_ID = 30_000_142;
const NOW = 100_000;
const FILLERS = 200;

// 200 overdue ordinary flights (no route: ROUTE_NOT_FOUND, cheap) that were due BEFORE the attacker, plus
// one encounter attacker that is due now, and a staging travelling encounter that owns it.
function backlogWorld({ marked = false } = {}) {
  const runtime = createLivingUniverseRuntime();
  const actors = [];
  const flights = [];
  for (let index = 0; index < FILLERS; index += 1) {
    const actor = world.actor(`filler_actor_${index}`);
    actors.push(actor);
    flights.push(world.flight(`filler_${index}`, [actor], {
      currentSystemID: SYSTEM_ID, phase: "docked", nextTransitionAtMs: 1_000 + index,
    }));
  }
  const attackerActor = world.actor("attacker_actor", { role: "pirate" });
  actors.push(attackerActor);
  const encounterID = "LUC-00000001";
  const attacker = world.flight("attacker", [attackerActor], {
    family: "pirate", currentSystemID: SYSTEM_ID, phase: "docked", encounterID,
    nextTransitionAtMs: NOW - 500,
    // The journey the encounter dispatched (kind conflict_attack, owner = the encounter).
    missionJourney: { ownerID: encounterID, kind: "conflict_attack", status: "outbound", stage: "waiting",
      systemIDs: [SYSTEM_ID], cursor: 0, readyAtMs: NOW - 500, casualties: [], hulls: {} },
  });
  flights.push(attacker);
  const { state } = world.installUniverse({ actors, flights, runtime, nowMs: NOW });
  state.encounters[encounterID] = {
    encounterID, phase: "staging", wingsTravel: true, defendersKeepWorking: true,
    attackerFlightID: "attacker", attackerFlightIDs: ["attacker"], defenderFlightIDs: [], defenderFlightID: "none",
    targetSystemID: SYSTEM_ID, startsAtMs: NOW, arrivalDeadlineMs: NOW + 600_000,
  };
  runtime.machines.rebuildFlightSchedule?.(NOW - 1_000);
  return { runtime, state, attacker, filler: (i) => state.flights[`filler_${i}`] };
}

const ran = (flight) => flight.lastError === "ROUTE_NOT_FOUND" || flight.nextTransitionAtMs > NOW + 1_000;

test("R1: roaming re-marks every tick and 200 overdue flights ahead: the overdue encounter attacker still runs on the next pass", () => {
  const w = backlogWorld();
  // Roaming says changed=true on every tick, so the conflict pass re-marks the attacker each time.
  w.runtime.machines.rescheduleChangedFlight(w.attacker, NOW);
  assert.ok(w.attacker.nextTransitionAtMs <= NOW, "the attacker is overdue before the pass");
  w.runtime.machines.runScheduledFlights({ scenes: new Map() }, NOW);
  assert.equal(ran(w.attacker), true,
    "ONE pass is enough: an encounter participant is not queued behind a standing due backlog");
});

test("R1 narrowness: ordinary overdue flights keep today's order, so the same fillers are served as on base", () => {
  const w = backlogWorld();
  w.runtime.machines.runScheduledFlights({ scenes: new Map() }, NOW);
  const served = Array.from({ length: FILLERS }, (_, i) => i).filter((i) => ran(w.filler(i)));
  const status = w.runtime.getSchedulerStatus(NOW);
  const limit = status.maxDueFlightsPerTick;
  assert.ok(served.length > 0 && served.length <= limit, `served ${served.length} of limit ${limit}`);
  // Fillers are served oldest-due first; the attacker takes one slot of the pass, never more.
  assert.deepEqual(served, Array.from({ length: served.length }, (_, i) => i), "queue order is untouched");
  assert.ok(served.length >= 1, "the ordinary flights are still served");
});

// P1 (Perf f97edd35): 250 retained encounters (20 staging) + 200 held trips over 60 s. The added per-pass work is
// the walk over the retained encounters; held trips are not marked dirty while held.
function p1World(encounters) {
  const runtime = createLivingUniverseRuntime();
  const actors = [], flights = [];
  for (let i = 0; i < 200; i += 1) {
    const actor = world.actor(`held_actor_${i}`);
    actors.push(actor);
    flights.push(world.flight(`held_${i}`, [actor], {
      family: i % 2 ? "hauler" : "miner", currentSystemID: SYSTEM_ID, phase: "mission_holding", encounterID: "LUC-HELD",
      nextTransitionAtMs: NOW - 1,
      missionJourney: { ownerID: "trip", kind: "freight", status: "outbound", stage: "travel", systemIDs: [SYSTEM_ID, SYSTEM_ID + 1],
        cursor: 0, casualties: [], hulls: {} },
    }));
  }
  const { state } = world.installUniverse({ actors, flights, runtime, nowMs: NOW });
  for (let i = 0; i < encounters; i += 1) {
    const phase = i < 20 ? "staging" : "resolved";
    state.encounters[`LUC-${i}`] = { encounterID: `LUC-${i}`, phase, wingsTravel: true, scheduledAtMs: NOW - i,
      attackerFlightIDs: [`gone_${i}`], defenderFlightIDs: [`held_${i % 200}`], resolvedAtMs: NOW };
  }
  state.encounters["LUC-HELD"] = { encounterID: "LUC-HELD", phase: "active", attackerFlightIDs: [], defenderFlightIDs: [] };
  return { runtime, state };
}
function medianPassMs(w) {
  const times = [];
  for (let second = 0; second < 60; second += 1) {
    const at = NOW + (second * 1_000);
    w.runtime.machines.rebuildFlightSchedule(at);
    const t0 = process.hrtime.bigint();
    w.runtime.machines.runScheduledFlights({ scenes: new Map() }, at);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return times.sort((a, b) => a - b)[30];
}

test("P1: 250 retained encounters (20 staging) + 200 held trips over 60 s: added due-pass cost is tiny, held trips stay clean", () => {
  const withEncounters = p1World(250), without = p1World(0);
  medianPassMs(withEncounters); medianPassMs(without);                       // warm up
  const a = medianPassMs(withEncounters), b = medianPassMs(without);
  console.log(`ℹ P1 median flights.due pass: ${a.toFixed(3)} ms with 250 encounters, ${b.toFixed(3)} ms with none (added ${(a - b).toFixed(3)} ms)`);
  assert.ok(a - b < 0.5, "Perf bar: the added median due-pass cost with 250 retained encounters is under 0.5 ms");
  for (let i = 0; i < 200; i += 1) {
    assert.equal(withEncounters.state.flights[`held_${i}`].encounterID, "LUC-HELD", "still held, never released by the pass");
    assert.equal(withEncounters.state.flights[`held_${i}`].missionJourney.cursor, 0, "no leg ran");
  }
});
