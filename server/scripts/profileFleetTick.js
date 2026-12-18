"use strict";

/**
 * FLEET TICK PROFILER (headless) -- the printing adapter over flightHarness.
 *
 * Answers the measurement docs/FLEET-SCALE.md calls "the one that decides
 * everything": what does one NPC think cost, and is the scene tick dominated by
 * per-entity work or by fixed overhead?
 *
 * The flying itself lives in server/scripts/flightHarness.js -- spawn, prime,
 * tick the real engine, capture spacing -- because a second caller needed it:
 * server/tests/fleetTrajectory.test.js asserts the same report this file
 * prints. Everything below is presentation.
 *
 * Usage:
 *   node server/scripts/profileFleetTick.js [--bots N] [--ticks N] [--system ID]
 *   node server/scripts/profileFleetTick.js --sweep 0,50,100,200,400
 *   node server/scripts/profileFleetTick.js --scenario fleetVsFleet --bots 165
 *   node server/scripts/profileFleetTick.js --scenario fleetVsFleet --bots 165 \
 *     --separation 12000 --ticks 2000 [--doctrine]
 *
 * Scenarios: "duels" (default) pairs every hull with its nearest neighbour --
 * the historical tick-cost shape, kept as the default so profiles stay
 * comparable. "fleetVsFleet" splits the spawn into two sides 60 km apart,
 * every hull shooting one called target on the enemy side: the one-shell
 * clump and the column approach the spacing metrics exist to measure. The
 * side split is by itemID halves, so use it single-stage rather than with
 * --sweep. "fcDuel" stages the alliance FC's mixed duel off authored fits and
 * flies it on its own supervisor -- --bots and --sweep mean nothing to it,
 * --line-hulls sizes it instead.
 *
 * --sim-step MS swaps the wall clock for a virtual one advancing MS of
 * simulated time per tick, so 600 ticks at 100 is a minute of flight no matter
 * how fast the box is. Off by default: the tick-cost numbers in
 * docs/FLEET-SCALE.md were all taken on the wall clock and stay comparable
 * only without it. Turn it on when the question is where the fleet ended up,
 * which is the mode server/tests/fleetTrajectory.test.js runs in.
 *
 * --doctrine (fleetVsFleet only) flies the same fight on real manual orders
 * shaped by the fleet movement doctrine -- battle-line stations for snipers,
 * per-hull banded orbits on a wing target for brawlers -- instead of bare
 * controller pokes. Run the scenario without it for the baseline and with it
 * for the after-numbers, on one build.
 *
 * WHAT THIS DOES NOT MEASURE: mv.broadcast and marshal cost are both a function
 * of connected sessions, and there are none here. A zero in those buckets means
 * "not exercised", not "free".
 */

// The profiler's own switch, and it has to be set before the harness pulls in
// space/tickProfiler. Everything else the run needs is in the harness's env
// block, which this require runs.
process.env.EVEJS_TICK_PROFILE = "1";

const path = require("path");

const { flyScenario, DEFAULT_TICKS, DEFAULT_BOTS } = require(
  path.join(__dirname, "./flightHarness"),
);

function parseArgs(argv) {
  // system stays 0 until asked for: each scenario has its own default (Jita
  // for the spawned ones, Otosela for the FC duel) and only the harness knows
  // which.
  const args = { system: 0, ticks: DEFAULT_TICKS, bots: DEFAULT_BOTS, sweep: null, scenario: "duels", doctrine: false, separationMeters: 0, simStepMs: 0, lineHullsPerSide: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--system") { args.system = Number(value); index += 1; }
    else if (flag === "--ticks") { args.ticks = Number(value); index += 1; }
    else if (flag === "--bots") { args.bots = Number(value); index += 1; }
    else if (flag === "--scenario") { args.scenario = String(value || "").trim(); index += 1; }
    else if (flag === "--doctrine") { args.doctrine = true; }
    else if (flag === "--separation") { args.separationMeters = Number(value); index += 1; }
    else if (flag === "--sim-step") { args.simStepMs = Number(value); index += 1; }
    else if (flag === "--line-hulls") { args.lineHullsPerSide = Number(value); index += 1; }
    else if (flag === "--sweep") {
      args.sweep = String(value).split(",").map((part) => Number(part.trim())).filter(Number.isFinite);
      index += 1;
    }
  }
  return args;
}

// Spacing metrics per stage (fleet movement doctrine, effort 1). The first
// run's numbers are the baseline the regression targets are set from, so they
// print beside the tick costs rather than in a separate tool. Lateral spread
// needs an arrival axis the mutual-duel scenario does not have; it reports
// n/a there and becomes meaningful once a closing fleet exists to measure.
function reportSpacing(spacing) {
  if (!spacing || spacing.count <= 0) return;
  const nn = spacing.nearestNeighbour;
  const lines = [
    "  spacing:",
    `    nearest neighbour      min ${Math.round(nn.minMeters)} m   median ${Math.round(nn.medianMeters)} m   max ${Math.round(nn.maxMeters)} m`,
    `    shell occupancy        ${spacing.shellOccupancy === null ? "n/a (no combat radii)" : spacing.shellOccupancy.toFixed(3)}`,
    `    band adherence         ${spacing.bandAdherence === null ? "n/a (no combat radii)" : spacing.bandAdherence.toFixed(3)}`,
    `    lateral spread         ${spacing.lateralSpread === null ? "n/a (no arrival geometry in this scenario)" : `rms ${Math.round(spacing.lateralSpread.rmsMeters)} m`}`,
    `    line straightness      ${spacing.lineStraightness === null ? "n/a (no line in this scenario)" : `rms ${Math.round(spacing.lineStraightness.rmsMeters)} m off axis`}`,
    `    wing focus             ${spacing.wingFocus === null ? "n/a (no wings in this scenario)" : spacing.wingFocus.toFixed(3)}`,
    `    melee containment      ${spacing.meleeContainment === null ? "n/a" : spacing.meleeContainment.toFixed(3)}`,
  ];
  console.log(lines.join("\n"));
}

function reportStage(stage) {
  // Everything below the wall line is work done inside a scene tick, so it is
  // divided by the ticks the scene actually took, not by the ticks asked for.
  // A scene with nobody in it sleeps between deadlines and a headless scene
  // never has anybody in it, so those two counts are not the same number
  // unless something keeps the scene awake — which the harness now does.
  const divisor = Math.max(1, stage.sceneTicks || stage.ticks);
  const skipped = stage.ticks - stage.sceneTicks;
  const lines = [
    "",
    `=== ${stage.label} — ${stage.entities} entities on grid, ${stage.ticks} ticks ===`,
    `  runtime.tick() wall   avg ${stage.wall.averageMs.toFixed(3)} ms   p95 ${stage.wall.p95Ms.toFixed(3)} ms   max ${stage.wall.maximumMs.toFixed(3)} ms`,
    `  scene ticks taken     ${stage.sceneTicks} of ${stage.ticks} requested` +
      (skipped > 0
        ? `  — ${skipped} slept, so per-tick costs below are per scene tick, not per request`
        : ""),
    `  scene tick work       ${stage.sceneTotalMsPerSceneTick.toFixed(3)} ms/tick`,
    "  per-subsystem (% of runtime wall time, nested rows included in their parent):",
  ];
  const wallMs = stage.wall.averageMs * stage.ticks;
  const labels = new Set(stage.rows.map((row) => row.label));
  const { isNestedLabel } = require("../src/space/tickProfiler");
  for (const row of stage.rows) {
    if (row.totalMs / divisor < 0.001) continue;
    const share = wallMs > 0 ? (row.totalMs / wallMs) * 100 : 0;
    const marker = isNestedLabel(row.label, labels) ? "↳" : " ";
    lines.push(
      `  ${marker} ${row.label.padEnd(30)} ${(row.totalMs / divisor).toFixed(3).padStart(9)} ms/tick ${share.toFixed(1).padStart(5)}%  (${row.calls} calls)`,
    );
  }
  console.log(lines.join("\n"));

  if (stage.groups) {
    for (const group of stage.groups) {
      console.log(
        `  ${group.label} (${group.memberIDs.length} hulls` +
        `${group.calledTargetID > 0 ? `, called target ${group.calledTargetID}` : ""}):`,
      );
      reportSpacing(group.spacing);
    }
  } else if (stage.spacing) {
    reportSpacing(stage.spacing);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  let report;
  try {
    report = flyScenario({
      systemID: args.system > 0 ? args.system : undefined,
      stages: args.sweep && args.sweep.length > 0 ? args.sweep : [args.bots],
      scenario: args.scenario,
      doctrine: args.doctrine,
      separationMeters: args.separationMeters,
      simStepMs: args.simStepMs,
      lineHullsPerSide: args.lineHullsPerSide,
      log: (line) => console.log(line.replace("[flightHarness]", "[profileFleetTick]")),
    }, args.ticks);
  } catch (error) {
    console.error(`[profileFleetTick] ${error.message}`);
    process.exitCode = 1;
    return;
  }

  for (const stage of report.stages) {
    reportStage(stage);
  }

  if (report.stages.length > 1) {
    console.log("\n=== marginal cost per entity ===");
    for (let index = 1; index < report.stages.length; index += 1) {
      const previous = report.stages[index - 1];
      const current = report.stages[index];
      const deltaEntities = current.entities - previous.entities;
      const deltaMs = current.sceneTotalMsPerSceneTick - previous.sceneTotalMsPerSceneTick;
      if (deltaEntities <= 0) continue;
      console.log(
        `  ${previous.entities} -> ${current.entities} entities: ` +
        `+${deltaMs.toFixed(3)} ms/tick = ${((deltaMs / deltaEntities) * 1000).toFixed(1)} us per entity per tick`,
      );
    }
  }

  console.log("\n[profileFleetTick] done. mv.broadcast/marshal are zero here by construction (no sessions).");
  process.exit(0);
}

main();
