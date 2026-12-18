#!/usr/bin/env node
"use strict";

// What is the population actually made of?
//
//   node tools/living-universe/censusPopulation.js          # 400 pilots
//   node tools/living-universe/censusPopulation.js 1000
//
// Nothing else in the tree answers that question. Every number in the doctrine
// work of the last week -- the tier spread per role, the hulls each tier ends up
// flying, how many pilots have a fallback at all -- came from a throwaway probe
// written in `_local/`, read once and deleted, and then written again by the next
// session. This is that probe with a name.
//
// It plans a population and reports on it. It spawns nothing, writes nothing to
// any world, and takes about ten seconds, almost all of it linking the static
// tables.
//
// TWO TRAPS THIS EXISTS TO SWALLOW
//
// The plan lives on `runtime.plan`, not on `runtime._testing`. `_testing` is two
// reach-ins for installing state; the world-free planning half has a real name.
//
// A script that touches the game store must run inside a scratch store or it is
// pointed at the played world with full write access. That is
// `tools/with-scratch-store.js --world`, with the flags BEFORE the script name --
// put `--world` after it and the store is empty, every type lookup returns null,
// and the census reads as a machine with no generated reference data. So this
// script re-launches itself through the wrapper rather than asking you to
// remember either half.

const path = require("path");
const cp = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const WRAPPER = path.join(ROOT, "tools", "with-scratch-store.js");

// A fixed clock, so two runs of the same size are the same census. The plan
// seeds identity off WORLD_GENESIS_SEED and only the timestamps move.
const FIXED_NOW_MS = 1756400000000;

function relaunchUnderScratchStore(args) {
  const result = cp.spawnSync(
    process.execPath,
    [WRAPPER, "--world", __filename, ...args],
    { stdio: "inherit", cwd: ROOT },
  );
  process.exit(result.status === null ? 1 : result.status);
}

function tally(rows, key) {
  const counts = new Map();
  for (const row of rows) {
    const value = key(row);
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return counts;
}

// A left-aligned first column and right-aligned counts, sized to the content, so
// a role name nobody has invented yet does not break the alignment.
function printTable(title, headers, rows) {
  console.log(`\n${title}`);
  const widths = headers.map((header, index) => Math.max(
    String(header).length,
    ...rows.map((row) => String(row[index]).length),
  ));
  const line = (cells) => cells
    .map((cell, index) => (index === 0
      ? String(cell).padEnd(widths[index])
      : String(cell).padStart(widths[index])))
    .join("  ");
  console.log("  " + line(headers));
  console.log("  " + widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) {
    console.log("  " + line(row));
  }
}

function main() {
  const size = Math.max(1, Math.trunc(Number(process.argv[2]) || 400));

  const runtime = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingUniverseRuntime.js",
  ));
  const stateStore = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingUniverseState.js",
  ));
  const populationCensus = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingPopulationCensus.js",
  ));
  const itemTypeRegistry = require(path.join(
    ROOT, "server", "src", "services", "inventory", "itemTypeRegistry.js",
  ));

  const planningStartedAt = process.hrtime.bigint();
  // Reconcile a state-shaped population, as startup does, so every later
  // count is read from the reconciled actors and flights. The clean plan is an
  // input to reconciliation, never the actual population reported below.
  const reconciled = runtime.plan.reconcilePopulationPlan(
    stateStore.buildDefaultState(), size, FIXED_NOW_MS,
  );
  const state = reconciled.state;
  const planningDurationMs = Number(process.hrtime.bigint() - planningStartedAt) / 1e6;
  const actors = Object.values(state.actors || {});
  console.log(`Planner build: ${planningDurationMs.toFixed(1)} ms for ${actors.length} pilots and ` +
    `${Object.keys(state.flights || {}).length} whole flights.`);

  const targetFamilyRows = state.familyAllocation?.rows || [];
  const actualFamily = new Map();
  for (const flight of Object.values(state.flights || {})) {
    const row = actualFamily.get(flight.family) || { flights: 0, ships: 0 };
    row.flights += 1;
    row.ships += (flight.actorIDs || []).length;
    actualFamily.set(flight.family, row);
  }
  const missingFamilies = [...actualFamily].filter(([family]) =>
    !targetFamilyRows.some(row => row.family === family));
  for (const [family, actual] of missingFamilies) {
    targetFamilyRows.push({ family, flights: 0, ships: 0, shipsPerFlight: 0, actual });
  }
  printTable("Movement families emitted by the role plan", ["family", "planned flights", "planned pilots", "actual flights", "actual pilots"],
    targetFamilyRows.filter(row => row.flights > 0).map(row => {
      const actual = actualFamily.get(row.family) || { flights: 0, ships: 0 };
      return [row.family, row.flights, row.ships, actual.flights, actual.ships];
    }));

  // The actor carries a type ID. Resolve it through the same registry
  // `defineDoctrine` resolves names through, so the hull this prints is the hull
  // the spawner would put on the grid -- and not the profile row's own name,
  // which is a description of the pilot rather than of the ship.
  const hullName = (typeID) => {
    const item = itemTypeRegistry.resolveItemByTypeID(Number(typeID) || 0);
    return (item && item.name) ? String(item.name) : `type ${typeID}`;
  };

  const TIERS = ["entry", "competent", "experienced", "specialist", "(none)"];
  const tierOf = (actor) => String(actor.skillTier || "") || "(none)";

  console.log(`Living-universe census: ${actors.length} pilot(s), ` +
    `${Object.keys(state.flights || {}).length} flight(s)`);

  // ------------------------------------------------------------------ by role
  const roles = [...new Set(actors.map((actor) => String(actor.role || "traffic")))].sort();
  const roleRows = roles.map((role) => {
    const inRole = actors.filter((actor) => String(actor.role || "traffic") === role);
    const byTier = tally(inRole, tierOf);
    return [role, ...TIERS.map((tier) => byTier.get(tier) || 0), inRole.length];
  });
  const totals = TIERS.map((tier) => actors.filter((actor) => tierOf(actor) === tier).length);
  roleRows.push(["TOTAL", ...totals, actors.length]);
  printTable("Skill tier by role", ["role", ...TIERS, "all"], roleRows);

  // ------------------------------------------------------------------ by hull
  // The question the ladder exists to answer: does a better pilot fly a better
  // hull? A tier whose hull list is identical to the tier below it is a ladder
  // that is not moving anybody.
  for (const tier of TIERS) {
    const inTier = actors.filter((actor) => tierOf(actor) === tier);
    if (inTier.length === 0) continue;
    const byHull = [...tally(inTier, (actor) => hullName(actor.shipTypeID))]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    printTable(
      `Hulls flown at ${tier} (${inTier.length} pilot(s))`,
      ["hull", "pilots"],
      byHull.map(([name, count]) => [name, count]),
    );
  }

  // -------------------------------------------------------------- the fallback
  // This count was 0 for as long as the fallback mechanism existed, because the
  // 240 authored doctrines declare none and only the imported packages do. It is
  // the single number that says whether the fallback code path can run at all.
  const withFallback = actors.filter((actor) => actor.fallbackDoctrineID);
  const flyingFallback = actors.filter((actor) => actor.primaryDoctrineID);
  console.log(`\nPilots with a fallback fit: ${withFallback.length} of ${actors.length}`);
  console.log(`Pilots currently flying one:  ${flyingFallback.length}`);
  if (withFallback.length > 0) {
    const byRole = [...tally(withFallback, (actor) => String(actor.role || "traffic"))]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    printTable("Fallback coverage by role", ["role", "pilots"],
      byRole.map(([role, count]) => [role, count]));
  }

  // ---------------------------------------------------------------- coverage
  // Does every NPC corporation the world hires from have every role it is
  // owed? Below the floor the answer is "not asked"; at or above it, an empty
  // cell here is the failure the floor exists to end. Counted by home
  // corporation and family, so a share flight on the right corporation counts.
  const livingCoverage = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingUniverseCoverage.js",
  ));
  const territorialPopulation = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingTerritorialPopulation.js",
  ));
  const coverageWork = {};
  const coverage = territorialPopulation.auditTerritorialCoverage(state, { work: coverageWork });
  console.log(`Coverage audit work: ${coverageWork.flightTableReads || 0} flight-table read(s), ` +
    `${coverageWork.roleCellIndexBuilds || 0} faction/role index build(s) for ` +
    `${coverage.roleCells.length} cells.`);
  console.log(`\nTerritorial deployment: ${coverage.corporations} employers audited; ` +
    `${coverage.roleCoverage.filled}/${coverage.roleCoverage.required} authorable faction/role targets; ` +
    `${coverage.missing.length} audit findings`);
  const byFaction = new Map();
  for (const cell of coverage.roleCells || coverage.cells) {
    const row = byFaction.get(cell.factionName) || { corporations: new Set(), cells: 0, filled: 0, flights: 0 };
    row.corporations.add(cell.corporationID);
    row.cells += 1;
    if (cell.flights > 0) row.filled += 1;
    row.flights += cell.flights;
    byFaction.set(cell.factionName, row);
  }
  printTable("Role coverage by faction", ["faction", "corps", "cells", "filled", "flights"],
    [...byFaction].map(([faction, row]) => [
      faction, row.corporations.size, row.cells, row.filled, row.flights,
    ]));
  printTable("Faction / role / corporation: legal coverage audit", [
    "faction", "role", "employer", "family", "target", "actual", "shortfall", "fallback", "fallback reason",
  ], (coverage.roleCells || []).map(cell => [
    cell.factionName,
    cell.role,
    cell.corporationName,
    cell.operatingFamily,
    cell.target,
    cell.actors,
    cell.shortfall,
    cell.fallbackActors,
    Object.keys(cell.fallbackReasons || {}).join(", ") || "primary specialist",
  ]));
  if (coverage.missing.length > 0) {
    printTable(`Coverage audit findings (${coverage.missing.length})`, ["faction", "role/key", "corporation", "reason"],
      coverage.missing.map((cell) => [
        cell.factionName || cell.factionID || "(flight)",
        cell.role || cell.key || cell.flightID || "(origin)",
        cell.corporationName || cell.corporationID || "",
        cell.reason,
      ]));
    const missingPacks = (coverage.coveragePacks || []).filter(pack => !pack.valid);
    for (const pack of missingPacks) {
      const employer = (state.corporateTerritories?.corporations || [])
        .find(row => Number(row.corporationID) === Number(pack.corporationID));
      console.log(`  pack ${pack.key}: bases=${(employer?.bases || []).map(base =>
        `${base.stationID}:${(base.routeIDs || []).filter(id => String(id).startsWith("mining_")).join(",") || "no-mining-route"}`).join(" ") || "none"}`);
      for (const base of employer?.bases || []) {
        const worldData = require(path.join(ROOT, "server", "src", "space", "worldData"));
        const station = worldData.getStationByID(base.stationID);
        const system = worldData.getSolarSystemByID(base.systemID);
        console.log(`    base ${base.stationID} ${station?.stationName || "?"} system=${base.systemID} security=${system?.security} belts=${worldData.getAsteroidBeltsForSystem(base.systemID).length}`);
      }
    }
  }
  console.log(`Allocation policy revision: ${state.factionAllocationRevision || 0}`);

  // --------------------------------------------------------------- workforce
  const workforce = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingEconomyIndustrialWorkforce.js",
  ));
  const economyInspector = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingEconomyInspector.js",
  ));
  const economyState = {};
  const workforceSeed = workforce.seed(economyState, FIXED_NOW_MS, undefined, {
    authoritativeManufacturerActors: actors,
  });
  const careerCoverage = workforce.auditCareerCoverage(economyState);
  const workforceSummary = economyInspector.summarizeIndustryWorkforce(economyState);
  const populationAllocation = {
    allocationPolicyRevision: state.factionAllocationRevision,
    coveragePolicyApplied: state.coveragePolicyApplied,
    coverage: state.populationCoverage,
    migration: state.populationMigration,
    pendingStockReturns: Array.isArray(state.pendingStockReturns)
      ? state.pendingStockReturns.length : 0,
  };
  const census = populationCensus.summarizePopulation({
    state,
    populationTarget: size,
    populationAllocation,
    workforce: workforceSummary,
  });
  console.log(`Population meaning: ${census.actualUniquePeople} unique authoritative people ` +
    `against configured target ${census.configuredPopulationTarget}; ` +
    `${census.actual.actorRows} actor rows and ${census.manufacturer.total} Manufacturer(s), ` +
    `allocated identities=${census.manufacturer.allocatedManufacturerIdentities}, ` +
    `intrinsic manufacturing capability=${census.manufacturer.intrinsicManufacturingCapable}/${census.manufacturer.total}, ` +
    `intrinsic research capacity=${census.manufacturer.intrinsicResearchCapable}/${census.manufacturer.total}, ` +
    `usable industry work=${census.manufacturer.manufacturersWithUsableIndustryWork}, ` +
    `work operational=${census.manufacturer.workOperational} (status ${census.manufacturer.workStatus}).`);
  console.log(`Population status: allocated=${census.status.allocated.cells}/${census.status.allocated.total} ` +
    `legal=${census.status.legallyBased.cells}/${census.status.legallyBased.total} ` +
    `operational=${census.status.operational.status} ` +
    `blocked=${census.status.blocked.value ? "yes" : "no"} ` +
    `migration=${census.migration.status}.`);
  if (census.status.operational.status === "unknown") {
    console.log(`  Work status unknown: ${census.status.operational.reason} ` +
      "A legal patrol route does not prove an economic role is operational.");
  }
  printTable("Faction population: configured target versus actual people", [
    "faction", "target", "actual", "shortfall",
  ], Object.values(census.target.factions).map(faction => [
    faction.factionName,
    faction.total,
    census.actual.factions[String(faction.factionID)]?.total || 0,
    Math.max(0, faction.total - (census.actual.factions[String(faction.factionID)]?.total || 0)),
  ]));
  printTable("Work blocks: configured target versus actual people", [
    "block", "target", "actual",
  ], Object.entries(census.target.blocks).map(([block, targetCount]) => [
    block, targetCount, census.actual.blocks[block] || 0,
  ]));
  printTable("Faction / role / corporation: configured target versus actual people", [
    "faction", "role", "employer", "target", "actual", "shortfall", "status",
  ], census.roleCells.map(cell => [
    cell.factionName,
    cell.role,
    cell.corporationName,
    cell.targetActors,
    cell.actualPeople,
    cell.shortfall,
    cell.operational
      ? "operational"
      : cell.operationalStatus === "unknown"
        ? `work status unknown: ${cell.operationalReason}`
        : cell.blocked ? "blocked" : "allocated/legal review",
  ]));
  printTable("Manufacturer identities by faction", [
    "faction", "target", "allocated", "intrinsic-manufacturing", "research-capable",
    "usable-industry-work", "slots", "work-status", "work-blockers",
  ], Object.values(census.manufacturer.byFaction).map(row => [
    row.factionName,
    row.targetPeople,
    row.people,
    row.intrinsicManufacturingCapable,
    row.researchCapable,
    row.usableIndustryWork,
    row.productionSlots,
    row.workStatus,
    Object.keys(row.workAvailabilityBlockers || {}).join(", ") || "none",
  ]));
  console.log(`Formation census: ${census.formations.complete.total} complete, ` +
    `${census.formations.malformedCount} malformed.`);
  console.log(`Migration: ${census.migration.status}; ` +
    `${census.migration.pendingRetirementCount} retirement(s) pending, ` +
    `${census.migration.pendingStockReturns} equipment handoff(s) pending.`);
  if (census.migration.blockerReasons.length > 0) {
    printTable("Migration and work blockers", ["reason", "count"],
      census.migration.blockerReasons.map(row => [row.reason, row.count]));
  }
  console.log(`Manufacturer intrinsic floor: ${careerCoverage.filled}/${careerCoverage.required} ` +
    `factions; allocated identities=${careerCoverage.allocatedManufacturerIdentities}, ` +
    `intrinsic manufacturing=${careerCoverage.intrinsicManufacturingCapableManufacturers}, ` +
    `intrinsic research=${careerCoverage.intrinsicResearchCapableManufacturers}, ` +
    `usable industry work=${careerCoverage.manufacturersWithUsableIndustryWork}, ` +
    `operational=${careerCoverage.workOperationalManufacturers} (${careerCoverage.workStatus}). ` +
    "Intrinsic capability is personal capacity; facility-backed work remains separate and #244 unresolved.");
  if (careerCoverage.missing.length > 0) {
    printTable(`Missing industrial career cells (${careerCoverage.missing.length})`,
      ["faction", "career", "corporation"],
      careerCoverage.missing.map(cell => [cell.factionID, cell.career, cell.corporationID]));
  }
  console.log(`Workforce seed created ${workforceSeed.created} pilot(s); ` +
    `employer policy revision ${economyState.industryWorkforceEmployerPolicyRevision || 0}`);

  // ------------------------------------------------------------ where fits come from
  // An imported package doctrine is `package_`-prefixed. The split says how much
  // of the world the import actually reaches, which is what the ladder changed.
  const packagePilots = actors
    .filter((actor) => String(actor.doctrineID || "").startsWith("package_")).length;
  console.log(`\nPilots flying an imported package doctrine: ${packagePilots} of ${actors.length}`);
  console.log(`Pilots flying an authored doctrine:         ${actors.length - packagePilots}`);

  const placement = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingFactionPlacementPolicy.js",
  ));
  const npcData = require(path.join(ROOT, "server", "src", "space", "npc", "npcData.js"));
  const resolveFittedLoadout = require(path.join(
    ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingDeploymentFits.js",
  )).createDeploymentFitResolver(npcData);
  const expectedRoles = state.populationCoverage?.roleTargets || placement.populationRoleBudgets(size).roles;
  const actualRoles = census.actual.roles;
  const roleBudgetValid = Object.keys(expectedRoles).every(role => (actualRoles[role] ?? 0) === expectedRoles[role]);
  const missingFitRows = actors.filter(actor => {
    if (!Number(actor.shipTypeID) || !actor.profileID || !actor.doctrineID) return true;
    const fittedLoadout = resolveFittedLoadout(actor);
    return !fittedLoadout || !fittedLoadout.items.some(item =>
      Number(item.typeID) === Number(actor.shipTypeID) && Number(item.quantity) === 1);
  });
  if (census.actualUniquePeople !== size || !roleBudgetValid || !coverage.complete ||
      census.formations.malformedCount > 0 || missingFitRows.length > 0) {
    console.error("Census acceptance failed: unique population, role budget, legal faction/role routes, " +
      "formation integrity, or fitted doctrine coverage is incomplete.");
    console.error(`  people=${census.actualUniquePeople}/${size} actorRows=${actors.length} ` +
      `roleBudget=${roleBudgetValid} territory=${coverage.complete} ` +
      `manufacturerFloor=${census.manufacturer.complete} workforce=${careerCoverage.complete} ` +
      `malformedFormations=${census.formations.malformedCount} incompleteFittedPilots=${missingFitRows.length}`);
    process.exitCode = 1;
  }
}

if (process.env.EVEJS_TEST_STORE_ISOLATED === "1") {
  main();
} else {
  relaunchUnderScratchStore(process.argv.slice(2));
}
