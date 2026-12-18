"use strict";

/**
 * WHAT DOES THIS FIT ACTUALLY REACH? (headless)
 *
 * `npm --prefix server test` proves every authored fit is *legal*. It says
 * nothing about the number that decides what a fleet-context hull does on grid:
 * fleetMovementDoctrine reads the role off the fitted guns, so a charge swap can
 * move a whole fleet from the back line into the melee and no test goes red.
 *
 * This spawns one of each doctrine into a real scene and prints what the
 * doctrine will decide about it -- role, median reach, the first weapon's
 * optimal, how far the fit sits from the 30 km sniper threshold, and the orbit
 * band that follows. No client, no TCP, game server stopped.
 *
 * Two catalogs contribute profiles. `--catalog alliance` (the default) is the
 * hand-authored alliance-war set. `--catalog package` is the 416 imported
 * doctrine packages, which is how the "they are all brawlers" reading of module
 * names becomes a measurement -- `--summary` prints the role histogram rather
 * than 416 lines. `--catalog all` walks both.
 *
 * Usage:
 *   node server/scripts/reportDoctrineReach.js
 *   node server/scripts/reportDoctrineReach.js --profile alliance_war_mixed_caldari_bs_sniper
 *   node server/scripts/reportDoctrineReach.js --catalog package --summary
 *   node server/scripts/reportDoctrineReach.js --system 30000142 --json
 *
 * Needs a generated world (`SetupEveJS.bat`) -- item names, dogma and the
 * static universe all come out of `_local/gameStore/data`. See
 * docs/SHIP-DOCTRINES.md § What does this fit actually reach.
 */

process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";
process.env.EVEJS_SKIP_NPC_STARTUP = "1";
process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";
process.env.EVEJS_GAMESTORE_OWNER_ROLE = process.env.EVEJS_GAMESTORE_OWNER_ROLE || "world";
process.env.EVEJS_PERSISTENCE_WORKER = process.env.EVEJS_PERSISTENCE_WORKER || "0";
// Spawning thirty-four hulls prints an [NpcEngage] line per hull per think, and
// the answer is a table at the end. Level 0 keeps warnings and errors; set
// EVEJS_LOG_LEVEL=1 to get the noise back.
process.env.EVEJS_LOG_LEVEL = process.env.EVEJS_LOG_LEVEL || "0";

const DEFAULT_SYSTEM_ID = 30_000_142; // Jita

const CATALOGS = new Set(["alliance", "package", "all"]);

function parseArgs(argv) {
  const args = {
    system: DEFAULT_SYSTEM_ID,
    profile: null,
    json: false,
    catalog: "alliance",
    summary: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--system") { args.system = Number(value); index += 1; }
    else if (flag === "--profile") { args.profile = String(value || "").trim(); index += 1; }
    else if (flag === "--catalog") { args.catalog = String(value || "").trim(); index += 1; }
    else if (flag === "--summary") { args.summary = true; }
    else if (flag === "--json") { args.json = true; }
  }
  return args;
}

// Both catalogs hand back profile rows; the only difference that matters here is
// which module they come from and how many there are.
function collectProfileIDs(args) {
  const ids = [];
  if (args.catalog === "alliance" || args.catalog === "all") {
    ids.push(...require(
      "../src/space/npc/governance/allianceWarDoctrineCatalog",
    ).getAllianceWarProfileRows().map((row) => String(row.profileID)));
  }
  if (args.catalog === "package" || args.catalog === "all") {
    ids.push(...require(
      "../src/space/npc/governance/packageDoctrineCatalog",
    ).getPackageProfileRows().map((row) => String(row.profileID)));
  }
  return ids.filter((profileID) => !args.profile || profileID === args.profile);
}

// The point of walking 416 fits is the shape of the whole set, not 416 lines.
// Counting the role the doctrine assigns -- and how many sit the wrong side of
// the sniper threshold -- is the measurement the brawler question wanted.
function printSummary(reports) {
  const byRole = new Map();
  for (const report of reports) {
    const role = String(report.role || "unknown");
    byRole.set(role, (byRole.get(role) || 0) + 1);
  }
  console.log(`profiles measured: ${reports.length}`);
  for (const [role, count] of [...byRole].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${role.padEnd(20)} ${count}`);
  }
}

// Far enough apart that nothing decides to shoot anything. Reach is read off
// dogma, not off a fight, so the hulls only have to exist.
function probePosition(index) {
  return { x: index * 250_000, y: 0, z: 0 };
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!CATALOGS.has(args.catalog)) {
    console.error(`[reportDoctrineReach] --catalog must be one of ${[...CATALOGS].join(", ")}`);
    process.exitCode = 1;
    return;
  }

  const runtime = require("../src/space/runtime");
  const npcService = require("../src/space/npc/npcService");
  const { describeEntityReach, formatReachLine } = require(
    "../src/_secondary/allianceAi/fleetReachReport",
  );

  if (runtime._tickHandle) {
    clearInterval(runtime._tickHandle);
    runtime._tickHandle = null;
  }

  const scene = runtime.ensureScene(args.system);
  if (!scene) {
    console.error(`[reportDoctrineReach] no scene for system ${args.system} -- is the world generated?`);
    process.exitCode = 1;
    return;
  }

  const profileIDs = collectProfileIDs(args);

  if (profileIDs.length <= 0) {
    console.error(`[reportDoctrineReach] no ${args.catalog} profile matched "${args.profile}"`);
    process.exitCode = 1;
    return;
  }

  const reports = [];
  const failures = [];
  profileIDs.forEach((profileID, index) => {
    let result;
    try {
      result = npcService.spawnNpcBatchInSystem(args.system, {
        amount: 1,
        runtimeKind: "nativeCombat",
        profileID,
        position: probePosition(index),
        radius: 0,
        anchorName: "DoctrineReachProbe",
      });
    } catch (error) {
      failures.push(`${profileID}: ${error.message}`);
      return;
    }
    const spawned = result && result.success === true && result.data
      ? (result.data.spawned || [])
      : [];
    if (spawned.length <= 0) {
      failures.push(`${profileID}: ${(result && result.errorMsg) || "SPAWN_FAILED"}`);
      return;
    }
    const entity = spawned[0].entity ||
      scene.getEntityByID(Number(spawned[0].entityRecord && spawned[0].entityRecord.entityID));
    if (!entity) {
      failures.push(`${profileID}: spawned but not on the scene`);
      return;
    }
    // The profile's own behaviour profile is what the supervisor would hand the
    // doctrine, and it is the escape hatch an authored `fleetRole` rides on --
    // reading reach without it would report a role no hull will ever fly.
    const controller = npcService.getControllerByEntityID(Number(entity.itemID));
    const behaviorProfile = (controller && controller.behaviorProfile) || {};
    reports.push({ profileID, ...describeEntityReach(entity, behaviorProfile) });
  });

  if (args.json) {
    console.log(JSON.stringify({ reports, failures }, null, 2));
  } else if (args.summary) {
    printSummary(reports);
    if (failures.length > 0) {
      console.log(`failed to spawn: ${failures.length}`);
    }
  } else {
    for (const report of reports) {
      console.log(`${report.profileID.padEnd(42)}  ${formatReachLine(report)}`);
    }
    if (failures.length > 0) {
      console.log("");
      for (const failure of failures) {
        console.log(`[reportDoctrineReach] FAILED ${failure}`);
      }
    }
  }

  if (failures.length > 0) {
    process.exitCode = 1;
  }
  // The runtime holds a persistence handle and an idle tick; nothing here needs
  // to survive the print.
  process.exit(process.exitCode || 0);
}

main();
