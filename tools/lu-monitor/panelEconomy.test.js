"use strict";
/**
 * The Economy workspace's own cases, run against app/economy.js itself.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelEconomy.test.js
 *
 * Economy was the Industry tab. Its Losses view is Conflict's loss list now, and
 * those cases moved to panelConflict.test.js with it; what is here is the chain,
 * the links out of it, and the Shortfalls link into Conflict.
 *
 * The tab's UI logic is a real module now, so this no longer lifts an inline
 * script out of an HTML file with `indexOf`. It mounts the same module graph the
 * browser loads -- app/main.js and everything it imports -- in a vm context with
 * a fake DOM, and asks it to render a synthetic `/api/industry` answer. The
 * mount is per test, which is what the vm buys over `import()`: Node caches a
 * module per process, so a shared graph would leak one test's `industryData`
 * into the next and make the suite order-dependent.
 *
 * What that covers is the class of bug this tab can actually have. Every table
 * on it is a string built from a field name, so a renamed or missing field is a
 * `TypeError` or a literal "undefined" in the markup, and neither shows up until
 * somebody opens the tab against a running server. Here it fails in 200 ms.
 *
 * What it deliberately does not do is check how anything looks. There is no
 * layout engine in a `vm` context and no attempt to fake one; the assertions are
 * about what is drawn, not where it lands.
 */

const test = require("node:test");
const assert = require("node:assert");

const { clickMention, createFakeDocument, mountModules } = require("./panelDom.js");

// One corporation with a whole chain against it, one with none, and one with no
// pilots -- the three shapes the tab has to tell apart.
function industryPayload({ corporationID = 0 } = {}) {
  const corporations = [
    {
      corporationID: 1000002,
      corporationName: "Ishukone Watch",
      hqSystemID: 30002780,
      hqSystemName: "Malkalen",
      hqStationID: 60000001,
      hqIsRegistered: true,
      operationalTerritory: { headquartersReason: "Local mining and hauling access",
        bases: [{ stationName: "Territorial home", permission: "owned", operatingSystemIDs: [1, 2] }] },
      stationCount: 31,
      stations: [{ stationID: 60000001, name: "Malkalen V - Moon 3" }],
      materials: { types: 6, typesStocked: 5, units: 88402, valueISK: 3.1e8, targetUnits: 109000, fillPercent: 81 },
      products: { types: 4, typesStocked: 4, units: 1148, valueISK: 4.1e9, targetUnits: 1400, fillPercent: 68 },
      activeJobs: 2,
      stalledJobs: 1,
      jobsCompleted: 412,
      jobsBuiltLastDay: 38,
      unitsBuiltLastDay: 142,
      gathering: { deposits: 612, pendingDeposits: 1, oreUnits: 204118, oreVolumeM3: 22453 },
      replacement: {
        pilots: 218, covered: 204, withGaps: 14, withHullGaps: 3,
        coveragePercent: 93.5, hullCoveragePercent: 98.6, missingTypeCount: 2,
      },
    },
    {
      corporationID: 1000003,
      corporationName: "Deep Core Mining Inc.",
      hqSystemID: 30000142,
      hqSystemName: "Yulai",
      hqStationID: 0,
      hqIsRegistered: false,
      stationCount: 44,
      stations: [],
      materials: { types: 8, typesStocked: 4, units: 204118, valueISK: 8.4e8, targetUnits: 0, fillPercent: 100 },
      products: { types: 2, typesStocked: 1, units: 2904, valueISK: 8.1e9, targetUnits: 3200, fillPercent: 52 },
      activeJobs: 0,
      stalledJobs: 0,
      jobsCompleted: 0,
      jobsBuiltLastDay: 0,
      unitsBuiltLastDay: 0,
      gathering: { deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0 },
      replacement: { pilots: 402, covered: 341, withGaps: 61, withHullGaps: 12, coveragePercent: 84.8, hullCoveragePercent: 97, missingTypeCount: 5 },
    },
    {
      corporationID: 1000004,
      corporationName: "Zainou",
      hqSystemID: 0,
      hqSystemName: null,
      hqStationID: 0,
      hqIsRegistered: false,
      stationCount: 11,
      stations: [],
      materials: { types: 0, typesStocked: 0, units: 0, valueISK: 0, targetUnits: 0, fillPercent: 100 },
      products: { types: 0, typesStocked: 0, units: 0, valueISK: 0, targetUnits: 0, fillPercent: 100 },
      activeJobs: 0,
      stalledJobs: 0,
      jobsCompleted: 0,
      jobsBuiltLastDay: 0,
      unitsBuiltLastDay: 0,
      gathering: { deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0 },
      replacement: null,
    },
  ];
  const nowMs = 1_700_000_000_000;
  const detail = corporationID === 1000002
    ? {
      corporationID: 1000002,
      corporationName: "Ishukone Watch",
      known: true,
      stations: [
        { stationID: 60000001, systemID: 30002780, name: "Malkalen V - Moon 3", systemName: "Malkalen", security: 0.6 },
        { stationID: 60000002, systemID: 30002781, name: "Ohkunen IX - Moon 2", systemName: "Ohkunen", security: 0.3 },
      ],
      // The economy's blueprint ledger for this owner: a real adopted original
      // at the research target, an invented one still on its floor, a copy on
      // the line and a copy nearly out of runs.
      blueprints: [
        {
          blueprintAssetID: "LEB-1", blueprintTypeID: 688, blueprintName: "Caracal Blueprint",
          productTypeID: 621, productTypeName: "Caracal", original: true, blueprintItemID: 9001,
          materialEfficiency: 8, timeEfficiency: 16, runsRemaining: null,
          stationID: 60000001, systemID: 30002780, inUseByJobID: "job-3", activity: "copying",
          updatedAtMs: nowMs - 1000,
        },
        {
          blueprintAssetID: "LEB-2", blueprintTypeID: 2489, blueprintName: "Warrior II Blueprint",
          productTypeID: 2488, productTypeName: "Warrior II", original: true, blueprintItemID: 0,
          materialEfficiency: 6, timeEfficiency: 10, runsRemaining: null,
          stationID: 60000001, systemID: 30002780, inUseByJobID: null, activity: null,
          updatedAtMs: nowMs - 1000,
        },
        {
          blueprintAssetID: "LEB-3", blueprintTypeID: 688, blueprintName: "Caracal Blueprint",
          productTypeID: 621, productTypeName: "Caracal", original: false, blueprintItemID: 0,
          materialEfficiency: 8, timeEfficiency: 16, runsRemaining: 12,
          stationID: 60000002, systemID: 30002781, inUseByJobID: "job-1", activity: "manufacturing",
          updatedAtMs: nowMs - 1000,
        },
        {
          blueprintAssetID: "LEB-4", blueprintTypeID: 688, blueprintName: "Caracal Blueprint",
          productTypeID: 621, productTypeName: "Caracal", original: false, blueprintItemID: 0,
          materialEfficiency: 8, timeEfficiency: 16, runsRemaining: 2,
          stationID: 60000001, systemID: 30002780, inUseByJobID: null, activity: null,
          updatedAtMs: nowMs - 1000,
        },
      ],
      blueprintCount: 4,
      // The living universe's loss log for this owner: a campaign loss with a
      // demand part-filled, a player kill re-shipped, and a grid loss the
      // economy refused a demand for.
      lost: {
        available: true, total: 3, lastDay: 2, playerCredited: 1,
        limit: 500, retentionMs: 30 * 24 * 60 * 60 * 1000,
        rows: [
          {
            lostAtMs: nowMs - 240_000, actorID: "a-9", pilotName: "Ranno Vekkander", pilotCharacterID: 98000009,
            role: "hauler", shipTypeID: 648, shipName: "Badger", corporationID: 1000002,
            corporationName: "Ishukone Watch", factionName: "Caldari State", homeStationID: 60000001,
            systemID: 30002780, systemName: "Malkalen", security: 0.6,
            cause: "conflict", encounterID: "enc-40118", encounterKind: "regional_campaign_engagement",
            campaignName: "Guristas raid", opponentName: "Guristas Production",
            killerCharacterID: 0, killerName: null,
          },
          {
            lostAtMs: nowMs - 1_620_000, actorID: "a-4", pilotName: "Kirtan Osimo", pilotCharacterID: 98000004,
            role: "escort", shipTypeID: 621, shipName: "Caracal", corporationID: 1000002,
            corporationName: "Ishukone Watch", factionName: "Caldari State", homeStationID: 60000001,
            systemID: 30002781, systemName: "Ohkunen", security: 0.3,
            cause: "conflict", encounterID: "enc-40092", encounterKind: "pirate_interdiction",
            campaignName: null, opponentName: "Guristas Production",
            killerCharacterID: 90000001, killerName: "Jorunn Ilkanen",
          },
          {
            lostAtMs: nowMs - 172_800_000, actorID: "a-2", pilotName: null, pilotCharacterID: 0,
            role: "miner", shipTypeID: 17478, shipName: "Retriever", corporationID: 1000002,
            corporationName: "Ishukone Watch", factionName: "Caldari State", homeStationID: 60000001,
            systemID: 30002780, systemName: "Malkalen", security: 0.6,
            cause: "physical", encounterID: "flight-loss:f-2:1", encounterKind: null,
            campaignName: null, opponentName: null, killerCharacterID: 0, killerName: null,
          },
        ],
      },
      materials: [
        { typeID: 34, typeName: "Tritanium", category: "mineral", quantity: 41208, target: 44000, valueISK: 2.08e8 },
        { typeID: 38, typeName: "Nocxium", category: "mineral", quantity: 0, target: 900, valueISK: 0 },
        { typeID: 1230, typeName: "Veldspar", category: "ore", quantity: 4902, target: 0, valueISK: 5.1e6 },
      ],
      products: [
        { typeID: 621, typeName: "Caracal", category: "ship", quantity: 34, target: 50, valueISK: 1.51e9 },
        { typeID: 2488, typeName: "Warrior II", category: "drone", quantity: 0, target: 120, valueISK: 0 },
      ],
      building: [
        {
          jobID: "job-1", status: "running", activity: "manufacturing", activityGroup: "manufacturing",
          corporationID: 1000002, stationID: 60000001, systemID: 30002780,
          pilotID: "p-1", pilotName: "Ashan Tenkiro",
          productTypeID: 621, productTypeName: "Caracal", blueprintName: "Caracal Blueprint",
          runs: 3, quantity: 3, inputUnits: 40000, inputValueISK: 2e8, outputValueISK: 4.5e8,
          startedAtMs: nowMs - 3_600_000, endsAtMs: nowMs + 840_000,
          completedAtMs: 0, remainingMs: 840_000, lastError: null,
        },
        {
          jobID: "job-2", status: "running", activity: "manufacturing", activityGroup: "manufacturing",
          corporationID: 1000002, stationID: 60000001, systemID: 30002780,
          pilotID: "", pilotName: null,
          productTypeID: 2488, productTypeName: "Warrior II", blueprintName: null,
          runs: 25, quantity: 25, inputUnits: 900, inputValueISK: 4e6, outputValueISK: 6e6,
          startedAtMs: nowMs - 7_200_000, endsAtMs: nowMs - 360_000,
          completedAtMs: 0, remainingMs: -360_000, lastError: "assigned-flight-missing",
        },
      ],
      built: [
        {
          jobID: "job-0", status: "completed", activity: "manufacturing", activityGroup: "manufacturing",
          corporationID: 1000002, stationID: 60000001, systemID: 30002780,
          pilotID: "p-2", pilotName: "Mirei Onaga",
          productTypeID: 602, productTypeName: "Kestrel", blueprintName: null,
          runs: 4, quantity: 4, inputUnits: 22000, inputValueISK: 5e6, outputValueISK: 8.4e6,
          startedAtMs: nowMs - 10_000_000, endsAtMs: nowMs - 540_000,
          completedAtMs: nowMs - 540_000, remainingMs: -540_000, lastError: null,
        },
      ],
      gathered: [
        {
          depositID: "d-1", status: "credited", source: "mining", assignedFlightID: "f-1",
          sourceFleetID: 0, sourceSystemID: 30002780,
          arrivalStationID: 60000001, destinationStationID: 60000001,
          ore: [
            { typeID: 1230, typeName: "Veldspar", quantity: 1200 },
            { typeID: 1228, typeName: "Scordite", quantity: 480 },
          ],
          oreUnits: 1680, oreVolumeM3: 184, refineryEfficiency: 0.52,
          createdAtMs: nowMs - 180_000,
          crew: {
            flightID: "f-1", kind: "flight", family: "mining", fleetID: 0, crewSize: 5,
            pilots: [{ actorID: "a-1", name: "Ashan Tenkiro", role: "miner", shipName: "Retriever" }],
            corporationID: 1000002, corporationName: "Ishukone Watch",
          },
        },
        {
          depositID: "d-2", status: "pending", source: "custody", assignedFlightID: "",
          sourceFleetID: 4471, sourceSystemID: 30002780,
          arrivalStationID: 60000001, destinationStationID: 60000001,
          ore: [{ typeID: 1228, typeName: "Scordite", quantity: 240 }],
          oreUnits: 240, oreVolumeM3: 36, refineryEfficiency: 0.5,
          createdAtMs: nowMs - 360_000,
          crew: {
            flightID: "", kind: "hired_crew", family: null, fleetID: 4471, crewSize: 0,
            pilots: [], corporationID: 0, corporationName: null,
          },
        },
      ],
      gatheredByOre: [
        { typeID: 1230, typeName: "Veldspar", units: 98420, deposits: 288, pendingUnits: 0 },
        { typeID: 1228, typeName: "Scordite", units: 61180, deposits: 174, pendingUnits: 240 },
      ],
      demands: [
        {
          demandID: "r-1", status: "pending", shipName: "Caracal", shipTypeID: 621,
          stationID: 60000001, requestedUnits: 3, fulfilledUnits: 1,
          createdAtMs: nowMs - 1_320_000, encounterID: null, actorID: null, valueISK: 0,
        },
        {
          demandID: "r-2", status: "pending", shipName: "Badger", shipTypeID: 648,
          stationID: 60000001, requestedUnits: 13, fulfilledUnits: 8,
          createdAtMs: nowMs - 240_000, encounterID: "enc-40118", actorID: "a-9", valueISK: 18_400_000,
        },
        {
          demandID: "r-3", status: "fulfilled", shipName: "Caracal", shipTypeID: 621,
          stationID: 60000001, requestedUnits: 9, fulfilledUnits: 9,
          createdAtMs: nowMs - 1_620_000, encounterID: "enc-40092", actorID: "a-4", valueISK: 6_100_000,
        },
      ],
      missing: [
        { typeID: 621, typeName: "Caracal", kind: "hull", pilots: 3, quantity: 3 },
        { typeID: 2488, typeName: "Warrior II", kind: "drone", pilots: 6, quantity: 24 },
      ],
      replacementNeeds: { state: "available", waitingDestroyed: 14, survivorRearm: 0, firstIssue: 0, history: 1,
        destroyedRows: [{ actorID: "a-1", pilotName: "Waiting pilot", corporationID: 1000002,
          corporationName: "Ishukone Watch", shipTypeID: 621, shipName: "Caracal", stage: "pending",
          createdAtMs: nowMs - 1_320_000, requirements: [], blockers: ["AWAITING_PILOT_ISSUE"] }],
        rearmRows: [], firstIssueRows: [], historyRows: [] },
    }
    : corporationID
      ? { corporationID, corporationName: "Deep Core Mining Inc.", known: false, stations: [], materials: [], products: [], building: [], built: [], gathered: [], gatheredByOre: [], demands: [], missing: [] }
      : null;
  return {
    ok: true,
    running: true,
    serverTime: nowMs,
    ageMs: 2000,
    stockCache: { ready: true, rows: 23408, catalogKeys: 23408 },
    totals: {
      corporations: 3,
      stations: 86,
      oreUnitsMined: 1904220,
      miningRuns: 4118,
      mineralUnitsRefined: 742806,
      pendingMiningDeposits: 1,
      activeJobs: 2,
      jobsCompleted: 412,
      outputUnitsProduced: 41930,
      inputUnitsConsumed: 880420,
      workforce: {
        total: 2910,
        busy: 1204,
        researchSkills: {
          current: true,
          policyRevision: 2,
          profiled: 2910,
          unprofiled: 0,
          tiers: { entry: 582, competent: 1164, experienced: 873, specialist: 291 },
        },
      },
      blueprints: { originals: 118, copies: 240, copyRunsAvailable: 1804 },
      blueprintTargets: { materialEfficiency: 8, timeEfficiency: 16 },
    },
    coverage: { available: true, ageMs: 41000, auditDurationMs: 88, error: null },
    corporations,
    detail,
  };
}

const FACTION_FIXTURE_NAMES = new Map([
  [500001, "Caldari State"], [500002, "Minmatar Republic"],
  [500003, "Amarr Empire"], [500004, "Gallente Federation"],
  [500010, "Guristas Pirates"], [500011, "Angel Cartel"],
  [500012, "Blood Raider Covenant"], [500019, "Sansha's Nation"],
  [500020, "Serpentis"],
]);

test("mineral reserve bars expose overlapping floors, custody, routes and unknown growth", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    if (payload.detail) payload.detail.mineralReserves = { state: "available", capturedAtMs: Date.now(), confidence: "bootstrap",
      burst: { blockers: [] }, families: [{ family: "Veldspar", grades: [{ name: "Veldspar II-Grade", quantity: 250, freeQuantity: 150, remainder: 50, efficiency: 0.5 }], outputs: [{ typeID: 34, typeName: "Tritanium", quantity: 200 }] }], mining: [{ mineralTypeID: 34, corporationID: 1000157, oreTypeName: "Veldspar", stationID: 60013993, shortage: 6000 }],
      minerals: [{ typeID: 34, name: "Tritanium", ready: 123, strategic: 500000000, working: 200000, sellFloor: 500000000,
        inUse: 40, orePotential: 200, promised: 0, inbound: 0, saleable: 0, burnPerDay: 20, refinedPerDay: 10,
        netPerDay: -10, growth: "no-positive-growth", daysToStrategic: null, sampleOnlineMs: 86400000,
        bases: [{ name: "Inquest HQ", ready: 123, strategic: 500000000, working: 200000, burnPerDay: 20 }] }] };
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "stock" } } });
  const view = panel.html("indview");
  for (const text of ["Mineral reserves", "Strategic", "Working", "In use", "Inquest HQ", "No positive growth", "Veldspar", "Bases, routes and rates", "Potential minerals", "Veldspar II-Grade"]) assert.ok(view.includes(text), text);
  // One bar for what is ready, with a mark for each target on it.
  assert.equal((view.match(/<progress/g) || []).length, 1);
  assert.equal((view.match(/class="[ws]" style="left:/g) || []).length, 2);
  assert.ok(!/NaN|undefined/.test(view));
});

test("TickGap: the periodic Economy poll re-reads the same faction at most every 30 s; a click, another faction or a plain call is never held back", async () => {
  const asked = [];
  const panel = await bootPanel({ industry: options => { asked.push(String(options.factionID || "") + ":" + String(options.corporationID || "")); return factionIndustryPayload(options); } });
  await panel.probe.pollEconomy();
  const base = asked.length;
  assert.ok(base >= 1, "the first read goes out");
  await panel.probe.pollEconomy(true);
  await panel.probe.pollEconomy(true);
  assert.equal(asked.length, base, "periodic polls inside 30 s of a good read send nothing");
  await panel.probe.pollEconomy();
  assert.equal(asked.length, base + 1, "a plain call (a click, a filter) always reads");
});

test("a mineral below working is Short only while the server still counts a shortfall", async () => {
  const mineral = (typeID, name, shortfall) => ({ typeID, name, ready: 100, strategic: 1000, working: 500,
    sellFloor: 1000, shortfall, inUse: 0, orePotential: 0, promised: 0, inbound: 1000 - 100 - shortfall,
    saleable: 0, netPerDay: 5, growth: "growing", daysToStrategic: 180, bases: [] });
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    if (payload.detail) payload.detail.mineralReserves = { state: "available", capturedAtMs: Date.now(),
      burst: { blockers: [] }, families: [], mining: [],
      minerals: [mineral(34, "Tritanium", 400), mineral(35, "Pyerite", 0)] };
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "stock" } } });
  const view = panel.html("indview");
  const statusOf = name => (new RegExp(name + "[\\s\\S]*?econtag \\w+\">([^<]+)<").exec(view) || [])[1];
  assert.equal(statusOf("Tritanium"), "Short");
  assert.equal(statusOf("Pyerite"), "Building up", "inbound supply covers the gap, so the server is not short");
});

test("materials show the working shortage apart from the long-term stockpile gap (#310)", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    if (payload.detail) payload.detail.materials = [
      { typeID: 34, typeName: "Tritanium", category: "mineral", quantity: 41208, target: 44000, valueISK: 2.08e8,
        workingShortage: 2792, stockpileTarget: 900000, stockpileGap: 858792 },
      { typeID: 35, typeName: "Pyerite", category: "mineral", quantity: 5000, target: 4000, valueISK: 1e6,
        workingShortage: 0, stockpileTarget: 5000, stockpileGap: 0 },
      { typeID: 1230, typeName: "Veldspar", category: "ore", quantity: 4902, target: 0, valueISK: 5.1e6 },
    ];
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "stock" } } });
  const view = plain(panel.html("indview"));
  assert.ok(view.includes("Working supply") && view.includes("Long-term stockpile"));
  const row = name => (new RegExp(name + "[\\s\\S]*?</tr>").exec(view) || [""])[0];
  assert.match(row("Tritanium"), /short 2,?792 for work/);
  assert.match(row("Tritanium"), /858,?792 to place/);
  assert.ok(!/short/.test(row("Pyerite")) && row("Pyerite").includes("goal met"));
  assert.ok(!/to place|goal/.test(row("Veldspar")), "no stockpile target, no stockpile figure");
  assert.ok(!view.includes("Long-term stockpile", view.indexOf("Stored products")),
    "products keep their five columns");
});

test("idle Manufacturers say why, from the scheduler's record, and the codes are not warnings (#276)", async () => {
  let nowMs = 0;
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    nowMs = payload.serverTime || Date.now();
    payload.factions.find(row => row.factionID === 500001).blockers = ["NO_INPUTS_AT_WORKPLACE", "NOTHING_TO_BUILD"];
    if (payload.detail) {
      const m = (n, idleReason, idleSinceMs) => ({ manufacturerIdentityID: "manufacturer:a" + n, pilotID: 900 + n, idleReason, idleSinceMs });
      payload.detail.manufacturers = [m(1, "WORKING", 0), m(2, "NO_INPUTS_AT_WORKPLACE", nowMs - 3_600_000),
        m(3, "NO_INPUTS_AT_WORKPLACE", nowMs - 600_000), m(4, "NOTHING_TO_BUILD", 0), m(5, "SOMETHING_NEW", 0),
        m(6, "AWAITING_SCHEDULER", 0)];
      payload.detail.building = [{ jobID: "j1", status: "running", manufacturerIdentityID: "manufacturer:a1" }];
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  const head = plain(panel.html("indhead"));
  assert.match(head, /Idle Manufacturers: <span title="NO_INPUTS_AT_WORKPLACE"><b>2<\/b> materials missing at the workplace \(longest 1h 00m\)/);
  assert.ok(head.includes("<b>1</b> nothing to build") && head.includes("<b>1</b> Something new"));
  assert.ok(head.includes("<b>1</b> between jobs, planner coming round"), "between-jobs pacing, not 'never looked at'");
  assert.ok(!head.includes("does not record why"));
  const chips = (head.match(/econattn[\s\S]*?<\/div>/) || [""])[0];
  assert.ok(!chips.includes("econchip"), "idle reasons are not warning chips");
});

test("codes that stop no job are not warnings, and Manufacturers read working or idle (#276)", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    const caldari = payload.factions.find(row => row.factionID === 500001);
    caldari.blockers = ["ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244", "STATION_NOT_IN_CATALOG", "PIRATE_INDUSTRY_FACILITY_MISSING"];
    if (payload.detail) {
      payload.detail.manufacturers = [1, 2, 3].map(n => ({ manufacturerIdentityID: "manufacturer:a" + n, pilotID: 900 + n }));
      payload.detail.building = [
        { jobID: "j1", status: "running", manufacturerIdentityID: "manufacturer:a1", pilotID: "901" },
        { jobID: "j2", status: "running", pilotID: "902" },
      ];
      payload.detail.stations = [{ stationID: 1 }, { stationID: 2 }];
      payload.detail.blueprintCount = 48;
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  const head = panel.html("indhead");
  const chips = (head.match(/econattn[\s\S]*?<\/div>/) || [""])[0];
  assert.ok(!chips.includes("ISSUE_244") && !chips.includes("STATION_NOT_IN_CATALOG"), "no warning chip for either");
  assert.ok(chips.includes("PIRATE_INDUSTRY_FACILITY_MISSING"), "a real blocker still warns");
  assert.ok(head.includes("does not stop jobs"), "both stay in the details, said for what they are");
  assert.ok(plain(head).includes("2</b> working now, <b>1</b> idle"));
  assert.ok(plain(head).includes("10 factory workers, 2 working"));
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  const tabs = plain(panel.html("factabs"));
  assert.ok(tabs.includes("48 in use") && tabs.includes("2 stations"));
});

test("no 'does not record why' note when nobody is idle (#276)", async () => {
  let idleWithoutReason = false;
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    if (payload.detail) {
      payload.detail.manufacturers = [1, 2].map(n => ({ manufacturerIdentityID: "manufacturer:a" + n, pilotID: 900 + n }));
      payload.detail.building = (idleWithoutReason ? [1] : [1, 2]).map(n =>
        ({ jobID: "j" + n, status: "running", manufacturerIdentityID: "manufacturer:a" + n }));
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  let head = plain(panel.html("indhead"));
  assert.ok(head.includes("2</b> working now, <b>0</b> idle"));
  assert.ok(!head.includes("does not record why"), "all working: nothing to explain");
  idleWithoutReason = true;
  await panel.probe.pollEconomy();
  head = plain(panel.html("indhead"));
  assert.ok(head.includes("1</b> working now, <b>1</b> idle"));
  assert.ok(head.includes("does not record why"), "an idle one with no recorded reason still says so");
});

test("Market view: world tiles, busiest stations, price spread, faction stations and one station's goods", async () => {
  const marketCalls = [];
  const station = (stationID, name, factionID) => ({ stationID, name, factionID, region: { regionID: 1, name: "The Forge" },
    hubTier: "regional", security: 0.946, rowsConsidered: 2 });
  const panel = await bootPanel({ market: parameters => {
    marketCalls.push(parameters.toString());
    const now = Date.now();
    if (parameters.get("stationID")) {
      return { ok: true, running: true, serverTime: now, ageMs: 0, sources: { publicStock: { state: "available" } },
        station: { ...station(60003760, "Jita IV - Moon 4", 500001), rowsTruncated: false, rows: [
          { typeID: 34, name: "Tritanium", quantity: 1500, publicQuantity: 1000, factionQuantity: 500, target: 2000,
            listedPrice: 6, anchorPrice: 5, priceVsAnchor: 1.2, stockOut: false,
            asks: { count: 1, lowestPrice: 6, volumeLeft: 300 }, bids: { count: 0, highestPrice: null, volumeLeft: 0 } },
          { typeID: 35, name: "Pyerite", quantity: 0, publicQuantity: 0, factionQuantity: 0, target: 900,
            listedPrice: null, anchorPrice: 10, priceVsAnchor: null, stockOut: true,
            asks: { count: 0, lowestPrice: null, volumeLeft: 0 }, bids: { count: 2, highestPrice: 9, volumeLeft: 40 } },
        ] } };
    }
    return { ok: true, running: true, serverTime: now, ageMs: 0, factionID: Number(parameters.get("factionID")) || 0,
      sources: { publicStock: { state: "unavailable", reason: "the market stock cache is still loading" },
        factionStock: { state: "available" } },
      market: {
        summary: { stationsConsidered: 1684, stationsWithStock: 37, stationsWithFactionAsk: 2,
          stationsWithFactionBuyOrder: 5, stockOutCount: 744000, rowsConsidered: 744899 },
        items: [{ typeID: 34, name: "Tritanium", stationsHolding: 37, stationsWithListedPrice: 37,
          listedPrice: { min: 5, median: 5, max: 5 }, spreadRatio: 1,
          lowestPricedStation: { stationID: 60003760, name: "Jita IV - Moon 4", price: 5 },
          highestPricedStation: { stationID: 60003760, name: "Jita IV - Moon 4", price: 5 } }],
        concentration: { coverage: { complete: false, reason: "bounded", undatedProcurementFillsExcluded: 3 },
          overall: { tradeValueISK: 2e6, busiestShare: 0.6, topThreeShare: 0.9,
            topStations: [{ stationID: 60003760, name: "Jita IV - Moon 4", share: 0.6 }] },
          faction: { tradeValueISK: 0, reason: "no trades", topStations: [] } },
        stations: [station(60003760, "Jita IV - Moon 4", 500001)],
        completeFitDepth: { value: null }, limits: { windowDays: 30 },
      } };
  } });
  await panel.probe.pollEconomy();
  assert.equal(marketCalls.length, 0, "no market read until the view is opened");
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "market" } } });
  await panel.settle();
  assert.equal(marketCalls.length, 1);
  assert.equal(marketCalls[0], "factionID=" + panel.probe.industryFactionID);
  let view = plain(panel.html("indview"));
  assert.ok(view.includes("Stations with stock") && view.includes("of 1684 economy stations"));
  assert.ok(view.includes("Public market stock unavailable: the market stock cache is still loading"));
  assert.ok(view.includes("stations that use it"), "fresh-world empty shelves are explained");
  assert.ok(view.includes("Whole cluster") && view.includes("60%") && view.includes("90%"));
  assert.ok(view.includes("no recorded trades in the window"), "the faction row says no trades, not zero");
  assert.ok(view.includes("3 undated buy-order fills left out"));
  assert.ok(view.includes("same price everywhere"));
  assert.ok(view.includes("Complete-fit depth") && view.includes("not available yet"));
  assert.ok(view.includes('data-mktstation="60003760"'));
  await panel.probe.pollEconomy();
  assert.equal(marketCalls.length, 1, "at most one market read a minute");
  panel.fire("indbody", "click", { "button[data-mktstation]": { dataset: { mktstation: "60003760" } } });
  await panel.settle();
  assert.match(marketCalls[1], /stationID=60003760/);
  view = plain(panel.html("indview"));
  assert.ok(view.includes("1000 / 500"), "public and faction stock are shown apart");
  assert.ok(view.includes("20% above"));
  assert.ok(view.includes("300 left from") && view.includes("40 wanted up to"));
  assert.ok(view.includes("empty shelf"));
});

test("Market view: phantom buy orders block shows stations, rows, ISK against the ceiling, next rolls, classes and red alerts", async () => {
  const phantom = {
    enabled: true, state: "running", reason: null, activeStations: 1312, activeSystems: 604, stationsTracked: 5210, rowsLive: 98123,
    nextRolls: [{ stationID: 60003760, name: "Jita IV - Moon 4", atMs: Date.now() + 60_000 }, { stationID: 60000004, name: null, atMs: Date.now() + 120_000 }],
    budget: { worldPaidIsk: 8.4e9, worldCapIsk: 1e10, worldRatio: 0.84, units: 5000, sales: 40, distinctPlayers: 3,
      topPlayer: { characterID: 9, paidIsk: 6e9, share: 0.71 }, topStations: [{ stationID: 60003760, name: "Jita IV - Moon 4", paidIsk: 2e9 }],
      topItems: [{ typeID: 34, name: "Tritanium", paidIsk: 1e9, units: 4 }], refused: { player_cap: 7 }, rarePaidIsk: 3e8, rareCapIsk: 2e9,
      red: { worldCeiling: true, onePlayerShare: true } },
    classBudget: { hub: { stations: 30, active: 9, budgetIsk: 4.5e7, spentIsk: 1e6 }, high: { stations: 3300, active: 990, budgetIsk: 1.4e9, spentIsk: 5e7 } },
    skippedUnpriced: 77, universe: { ranges: 116, items: 1978, estimated: 648 }, worldHalted: false, killSwitch: { engaged: false },
    red: { worldCeiling: true, onePlayerShare: true, serviceStoppedWithRows: false },
    follow: { enabled: true, state: "running", dirty: 4, dirtyDropped: 0, callsToday: 31, rowsCapped: 1250, rowsWithdrawn: 12,
      refusedUpdating: 2, lastCheckAtMs: 0, errors: 0 },
  };
  const answer = (market) => ({ ok: true, running: true, serverTime: Date.now(), ageMs: 0, sources: {}, market });
  const base = { summary: { stationsConsidered: 1, stationsWithStock: 0, stockOutCount: 0, rowsConsidered: 0 }, items: [],
    concentration: { coverage: {}, overall: { tradeValueISK: 0 }, faction: null }, stations: [], completeFitDepth: { value: null }, limits: { windowDays: 30 } };
  let reply = answer({ ...base, phantomBids: phantom });
  const panel = await bootPanel({ market: () => reply });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "market" } } });
  await panel.settle();
  const view = plain(panel.html("indview"));
  assert.ok(view.includes("Phantom buy orders") && view.includes("running"));
  assert.ok(view.includes("1312") && view.includes("604 systems"), "stations and systems with bids now");
  assert.ok(view.includes("98123"), "rows on sale");
  assert.ok(view.includes("8.40B ISK") && view.includes("10.00B ISK world ceiling") && view.includes("84%"));
  assert.ok(view.includes("71%") && view.includes("3 sellers"), "top player share");
  assert.ok(view.includes("Jita IV - Moon 4") && view.includes("station 60000004"), "next re-rolls, unnamed stations by id");
  assert.ok(view.includes("hub") && view.includes("9 of 30") && view.includes("45.0M ISK"), "class budgets");
  assert.ok(view.includes("Left out, no price") && view.includes("77") && view.includes("648 more are priced by a group-median estimate"));
  assert.ok(view.includes("The world ceiling is 84% used.") && view.includes("over 71% of today"), "red alerts say why");
  assert.ok(view.includes("player cap 7"));
  assert.ok(view.includes("Rare loot paid today") && view.includes("300.0M ISK") && view.includes("2.00B ISK rare cap"));
  assert.ok(view.includes("Price follow (on): 1250 bids held under a player or faction price, 12 withdrawn until their re-roll, 4 items waiting"),
    "b23 C2: the price-follow line");
  assert.ok(view.includes("Sales refused while a price moved: 2") && view.includes("Book reads today: 31"));
});

test("Market view: no phantom block (older snapshot or service never started) says so instead of showing zeros", async () => {
  const reply = { ok: true, running: true, serverTime: Date.now(), ageMs: 0, sources: {}, market: {
    summary: { stationsConsidered: 1, stationsWithStock: 0, stockOutCount: 0, rowsConsidered: 0 }, items: [],
    concentration: { coverage: {}, overall: { tradeValueISK: 0 }, faction: null }, stations: [], completeFitDepth: { value: null }, limits: { windowDays: 30 } } };
  const panel = await bootPanel({ market: () => reply });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "market" } } });
  await panel.settle();
  const view = plain(panel.html("indview"));
  assert.ok(view.includes("Phantom buy orders: not running on this server"));
  assert.ok(!view.includes("Bid rows on sale"));
});

function factionIndustryPayload({ factionID = 0, corporationID = 0 } = {}) {
  const selectedFactionID = Number(factionID) || 0;
  const selectedCorporationID = Number(corporationID) || 0;
  const base = industryPayload({
    corporationID: selectedFactionID === 500001
      ? selectedCorporationID || 1000002
      : 0,
  });
  const emptyStock = {
    available: true, types: 0, typesStocked: 0, units: 0, valueISK: 0,
    targetUnits: 0, fillPercent: 100,
  };
  const factions = [...FACTION_FIXTURE_NAMES].map(([id, name]) => id === 500001
    ? {
        factionID: id, factionName: name, state: "available",
        stationCount: 86, capableFacilities: 86, usableFacilities: 86,
        corporations: base.corporations,
        materials: base.corporations[0].materials,
        products: base.corporations[0].products,
        activeJobs: 2, stalledJobs: 1, jobsCompleted: 412,
        jobsBuiltLastDay: 38, unitsBuiltLastDay: 142, completedOutputUnits: 9_200,
        workforce: {
          allocatedPeople: 10, intrinsicallyCapable: 10,
          usableIndustryWork: 7, workOperational: 0, workOperationalUnknown: 10,
        },
        sharedFactionFacilities: 0,
        gathering: base.corporations[0].gathering,
        replacement: base.corporations[0].replacement,
        blockers: [],
      }
    : {
        factionID: id, factionName: name, state: "empty", stationCount: 0,
        capableFacilities: 0, usableFacilities: 0, corporations: [],
        materials: { ...emptyStock }, products: { ...emptyStock },
        activeJobs: 0, stalledJobs: 0, jobsCompleted: 0,
        jobsBuiltLastDay: 0, unitsBuiltLastDay: 0,
        gathering: { deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0 },
        replacement: null,
        blockers: id >= 500010
          ? ["PIRATE_INDUSTRY_FACILITY_MISSING", "PIRATE_LOGISTICS_ROUTE_SOURCE_UNAVAILABLE"]
          : [],
      });
  let detail = null;
  if (selectedFactionID === 500001) {
    detail = {
      ...base.detail,
      factionID: 500001,
      factionName: "Caldari State",
      corporationID: selectedCorporationID || null,
      corporations: selectedCorporationID
        ? base.corporations.filter(row => row.corporationID === selectedCorporationID)
        : base.corporations,
      factionStations: base.detail.stations,
      blockers: [],
    };
  } else if (selectedFactionID) {
    detail = {
      known: true, factionID: selectedFactionID,
      factionName: FACTION_FIXTURE_NAMES.get(selectedFactionID), corporationID: null,
      corporations: [], stations: [], factionStations: [], materials: [], products: [],
      building: [], built: [], gathered: [], gatheredByOre: [], demands: [], blueprints: [],
      manufacturers: [], missing: [],
      lost: { available: false, rows: [], total: 0, lastDay: 0 },
      blockers: factions.find(row => row.factionID === selectedFactionID).blockers,
    };
  }
  return {
    ...base,
    totals: {
      ...base.totals,
      factionWorkforce: {
        allocatedPeople: 90, intrinsicallyCapable: 90,
        usableIndustryWork: 70, workOperational: 0, workOperationalUnknown: 90,
      },
    },
    stockAvailable: true,
    sources: {
      factionStock: { state: "available", stationRows: 3984, aggregateRowsExcluded: 1255 },
      marketStock: { state: "unavailable", reason: "not captured in fixture" },
    },
    factions,
    detail,
  };
}

/**
 * The panel, running.
 *
 * `art` decides whether the icon route is answered as available, which is the
 * one switch that changes what every table on the tab draws.
 *
 * The entry is app/main.js, so this boots the page exactly as the browser does
 * -- every tab's module loaded, its listeners registered, and its first poll
 * away. The three intervals `boot` sets land on the stubbed `setInterval` below
 * and never fire, so nothing polls a second time unless a test asks it to.
 */
async function bootPanel({ art = { available: true, chrome: [] }, industry = industryPayload, market = null } = {}) {
  const { document, nodes, listeners } = createFakeDocument();
  const requests = [];
  const context = {
    console,
    Date,
    Math,
    JSON,
    URL,
    URLSearchParams,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 1, addEventListener() {}, location: { href: "http://127.0.0.1:8099/" } },
    location: { href: "http://127.0.0.1:8099/" },
    navigator: { userAgent: "node" },
    async fetch(url) {
      requests.push(String(url));
      const route = String(url).split("?", 1)[0];
      const body = route === "api/art"
        ? art
        : route === "api/industry"
          ? industry({
            factionID: Number(new URLSearchParams(String(url).split("?")[1] || "").get("factionID")) || 0,
            corporationID: Number(new URLSearchParams(String(url).split("?")[1] || "").get("corporationID")) || 0,
          })
          : route === "api/market" && market
            ? market(new URLSearchParams(String(url).split("?")[1] || ""))
          // Every other tab's poll runs at load. An empty-but-valid answer keeps
          // them quiet without pretending this test covers them.
          : { available: false, contracts: [], totals: {}, errors: [], message: "not under test" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);

  // `probe` is what the inline-script version handed out, kept so the cases read
  // the same. The state fields are getters rather than values: a module
  // namespace is a live view, and snapshotting one here would assert against
  // whatever it held at mount rather than at the assertion.
  const probe = {
    get industryData() { return app.economy.industryData; },
    get industryView() { return app.economy.industryView; },
    get industryFactionID() { return app.economy.industryFactionID; },
    get industryCorporationID() { return app.economy.industryCorporationID; },
    get art() { return app.art.art; },
    industryRailRows: app.economy.industryRailRows,
    pollEconomy: app.economy.pollEconomy,
    pollMarket: app.economy.pollMarket,
    renderIndustry: app.economy.renderIndustry,
    selectTab: app.shell.selectTab,
  };

  return {
    app,
    probe,
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    node: (id) => nodes.get(id),
    body: () => document.body,
    requests,
    listeners,
    // A synthetic click, matched the way the real handler matches: by selector.
    fire(id, type, matches) {
      const handlers = listeners.get(id + ":" + type) || [];
      const event = {
        target: {
          id: matches.id || "",
          value: matches.value || "",
          closest: (selector) => matches[selector] || null,
        },
      };
      if (matches.id) event.target.id = matches.id;
      for (const handler of handlers) handler(event);
      return handlers.length;
    },
    // A click is not awaited by the thing that fired it, so a gesture that leads
    // to a read finishes a few microtasks later. This is that wait, and nothing
    // more: no timers are involved.
    settle() {
      return new Promise((resolve) => setImmediate(resolve));
    },
  };
}

// Numbers with their thousands separators taken out.
//
// The panel formats every number with `toLocaleString`, and the locale a `vm`
// context resolves to is not the one this process resolves to -- so "1,904,220"
// and "1 904 220" are the same answer and only one of them can be written in an
// assertion. Comparing digits is the only spelling that is true on both.
function plain(html) {
  return String(html).replace(/(\d)[,\s  ](?=\d{3}\b)/g, "$1");
}

// Exported so a one-off probe can boot the panel and print what it drew, which
// is the whole debugging loop available for a file with no browser.
module.exports = { bootPanel, industryPayload, plain };

test("the corporation's name opens it in the inspector from the industry summary", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();

  assert.equal(clickMention(panel.listeners, panel.html("indhead"), "corp"), "corp:1000002");
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.equal(panel.app.inspector.inspectorCurrent().id, "1000002");
  assert.ok(panel.requests.includes("api/industry"), "the Overview tab reads the summary rows");
  assert.ok(panel.html("insphead").includes("Ishukone Watch"), panel.html("insphead"));
  assert.ok(panel.html("inspbody").includes("Malkalen"), "and draws the headquarters");
});

test("the Economy foot reports invention outcomes, accrued ingredients and quarantined lanes", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    payload.totals.exotic = { invention: { succeeded: 2, failed: 3, deferred: 4 },
      lanes: [{ lane: "datacore" }, { lane: "decryptor" }], generated: 6, quarantined: 1 };
    return payload;
  } });
  await panel.probe.pollEconomy();
  const foot = plain(panel.html("indfoot"));
  assert.ok(foot.includes("invention 2 won / 3 lost (4 waiting for datacores)"));
  assert.ok(foot.includes("exotic lanes 2, 6 units accrued"));
  assert.ok(foot.includes('<span class="warnv">1 lane(s) quarantined</span>'));
});

test("the industry tab draws the rail and a corporation's overview", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();

  // The diagnostics line is the tab's first: the six-stage chain strip that used
  // to sit above it drew an empty band and is gone.
  assert.equal(panel.node("indchain"), null, "no chain strip in the page");
  const foot = plain(panel.html("indfoot"));
  assert.ok(foot.includes("stock cache ready, 23408 rows"));
  assert.ok(foot.includes("2910 industrialists, 1204 busy"));
  assert.ok(foot.includes("R&amp;D skills r2: 2910/2910 profiled"));
  assert.ok(foot.includes("tiers E/C/X/S 582/1164/873/291"));
  assert.ok(foot.includes("replacement audit"));

  // The rail lists every corporation, and the tab has landed on the first.
  const rail = panel.html("indraillist");
  assert.ok(rail.includes("Ishukone Watch"));
  assert.ok(rail.includes("Deep Core Mining Inc."));
  assert.ok(rail.includes("Zainou"));
  // docs/LU-MONITOR.md: missing current-needs evidence is unavailable, not zero.
  assert.ok(rail.includes("unavailable"), "an absent current-needs source does not assert an empty population");
  assert.equal(panel.probe.industryCorporationID, 1000002,
    "the tab lands on the first corporation rather than on an empty column");
  assert.ok(panel.html("indhead").includes("Ishukone Watch"));
  assert.match(panel.html("indhead"), /HQ <b><span class="ent" data-ent="system:\d+"[^>]*>Malkalen<\/span><\/b>/,
    "the headquarters is named, and opens its system in the inspector");
  assert.ok(panel.html("indhead").includes("Registered HQ"));
  assert.ok(panel.html("indhead").includes("Operational HQ: Territorial home"));
  assert.ok(panel.html("indhead").includes("Local mining and hauling access"));

  // Overview: the six numbers, the deepest stock, and the gaps.
  const view = panel.html("indview");
  assert.ok(view.includes("Ore in"));
  assert.ok(view.includes("Deepest stock"));
  assert.ok(view.includes("Caracal"));
  assert.ok(view.includes("What it cannot replace"));
  assert.ok(view.includes("Oldest loss awaiting a hull"));
  // The overdue job must not be reported as the next one off the line.
  assert.ok(view.includes("next off in 00:14:00"), "the soonest job still ahead of itself");
  assert.ok(!/next off in -/.test(view));
  assert.ok(!view.includes("undefined"), "no field name has been renamed out from under the markup");
  assert.ok(!view.includes("NaN"), "every number on the overview resolves");
});

test("the current Industry contract navigates nine factions with corporation drill-down", async () => {
  const panel = await bootPanel({ industry: factionIndustryPayload });
  await panel.probe.pollEconomy();

  const rail = panel.html("indraillist");
  assert.equal((rail.match(/data-faction=/g) || []).length, 9);
  assert.ok(rail.includes("Caldari State"));
  assert.ok(rail.includes("Guristas Pirates"));
  assert.ok(!rail.includes(">ORE<"));
  assert.ok(rail.indexOf("Caldari State") < rail.indexOf("Minmatar Republic"));
  assert.ok(rail.indexOf("Minmatar Republic") < rail.indexOf("Amarr Empire"));
  assert.equal(panel.probe.industryFactionID, 500001);
  assert.equal(panel.probe.industryCorporationID, 0,
    "faction detail is the primary selection rather than an implicit owner");
  assert.ok(plain(panel.html("indfoot")).includes("3984 station rows"));
  assert.ok(plain(panel.html("indfoot")).includes("1255 aggregate rows excluded"));
  assert.ok(panel.html("indfoot").includes("public market unavailable"));
  assert.ok(!panel.html("indfoot").includes("stock cache ready, 0 rows"),
    "missing public-market state does not zero persisted faction availability");
  assert.ok(panel.html("indsubnav").includes("faction planning and shared availability"));
  assert.ok(panel.html("indfoot").includes("90 allocated Manufacturers"));
  assert.ok(panel.html("indhead").includes("7</b> facility-backed usable"));
  assert.ok(!panel.html("indhead").includes("#244 operational"), "the closed #244 code is not a headcount (#276)");
  assert.ok(plain(panel.html("indhead")).includes("9200</b> completed output units"));

  panel.fire("indbody", "click", {
    'button[data-indcorp]': { dataset: { indcorp: "1000002" } },
  });
  await panel.settle();
  assert.equal(panel.probe.industryFactionID, 500001);
  assert.equal(panel.probe.industryCorporationID, 1000002);
  const drilledRequest = panel.requests.filter(url => url.startsWith("api/industry")).at(-1);
  assert.ok(drilledRequest.includes("factionID=500001"));
  assert.ok(drilledRequest.includes("corporationID=1000002"));

  panel.fire("indbody", "click", {
    'button[data-faction]': { dataset: { faction: "500010" } },
  });
  await panel.settle();
  assert.equal(panel.probe.industryFactionID, 500010);
  assert.equal(panel.probe.industryCorporationID, 0,
    "switching faction clears the former corporation drill-down");
  assert.ok(panel.html("indhead").includes("PIRATE_INDUSTRY_FACILITY_MISSING"));
  assert.ok(panel.html("indhead").includes("PIRATE_LOGISTICS_ROUTE_SOURCE_UNAVAILABLE"));
});

test("the sub-nav switches view without asking the server again", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  const before = panel.requests.length;

  assert.equal(panel.fire("indbody", "click", {
    'button[data-indview]': { dataset: { indview: "factory" } },
  }), 1, "the body carries one click handler");
  assert.equal(panel.probe.industryView, "factory");
  assert.equal(panel.requests.length, before,
    "the detail arrived whole, so a view change costs no request");

  // The floor is the client's industry window: three inner lists under a strip
  // of filters, and it opens on Jobs because that is what the view was.
  assert.ok(panel.html("indview").includes('id="factabs"'), "the view is the floor's skeleton");
  const tabs = panel.html("factabs");
  for (const name of ["Blueprints", "Facilities", "Jobs"]) {
    assert.ok(tabs.includes(name), `the floor carries the "${name}" list`);
  }
  assert.ok(tabs.includes('data-factab="jobs" aria-selected="true"'), "and opens on Jobs");
  const factory = panel.html("factable");
  assert.ok(factory.includes("Building now"));
  assert.ok(factory.includes("Build log"));
  assert.ok(factory.includes("<th>Status</th>"), "the finish clock is the client's status cell");
  assert.ok(factory.includes("assigned-flight-missing"), "a job's own error is on its row");
  assert.ok(factory.includes("3 runs"), "the run count sits under the blueprint name");
  assert.ok(factory.includes("x 3"), "and beside the status as the client writes it");
  assert.ok(factory.includes("corporation line"), "a job with no pilot is the corporation's");
  assert.ok(factory.includes("Malkalen V - Moon 3"), "the facility is named");
  assert.ok(factory.includes('class="sec hi">0.6'), "with its security beside it");
  assert.ok(!factory.includes("undefined"));
  // Two bars: one running normally, one past its own finish time.
  assert.ok(factory.includes('class="bar late"'), "an overdue job is drawn red");
  assert.ok(factory.includes('class="play now"'), "and a running one green");
  assert.ok(/width:\s*8[0-9]%/.test(factory), "a job an hour into a 74 minute run is most of the way along");

  for (const [key, needle] of [
    ["gather", "Recent deliveries"],
    ["stock", "Stored products"],
    ["short", "Losses awaiting replacement"],
  ]) {
    panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: key } } });
    assert.equal(panel.probe.industryView, key);
    assert.ok(panel.html("indview").includes(needle), `the ${key} view draws its own tables`);
    assert.ok(!panel.html("indview").includes("undefined"), `the ${key} view resolves every field`);
  }
  assert.equal(panel.requests.length, before, "still no extra request");
});

test("gather keeps both honest attribution limits on the page", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "gather" } } });
  const html = panel.html("indview");
  // A custody delivery has no flight on purpose, so it must not read as a
  // flight that has gone missing.
  assert.ok(html.includes("hired crew"));
  assert.ok(html.includes("fleet 4471"));
  assert.ok(!html.includes("flight is gone"));
  assert.ok(html.includes("Ashan Tenkiro"), "a real flight names its pilots");
  assert.ok(html.includes("+4 more"), "and says how many it did not name");
  assert.ok(html.includes("waiting"), "ore not yet credited is marked");
});

test("gather distinguishes ice supplier, requester and receiving station", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    if (payload.detail && payload.detail.gathered.length) {
      Object.assign(payload.detail.gathered[0], {
        corporationID: 1000009, supplierCorporationID: 98190101,
        supplierCorporationName: "Caldari Mining Company",
        requestedCorporationID: 1000009, requestedCorporationName: "Caldari Provisions",
        stationID: 60000880, destinationStationName: "Halaima",
      });
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "gather" } } });
  const html = panel.html("indview");
  assert.ok(html.includes("Supplier: Caldari Mining Company"));
  assert.ok(html.includes("requester: Caldari Provisions"));
  assert.match(html, /<td class="econdest">Halaima/, "the destination has its own column");
});

test("the item art is the client's own, and its absence costs only the pictures", async () => {
  const withArt = await bootPanel();
  await withArt.probe.pollEconomy();
  withArt.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "stock" } } });
  const drawn = withArt.html("indview");
  assert.ok(withArt.requests.includes("api/art"), "the tab loads the art manifest itself");
  // The route panel.js already serves for the fitting ring, per type ID.
  assert.ok(drawn.includes("url(icon/34)"), "Tritanium is drawn with type 34's own icon");
  assert.ok(drawn.includes("url(icon/621)"), "and the Caracal with its hull icon");
  assert.ok(drawn.includes('class="ico"'));

  // Ore stacks on a delivery, and the small variant.
  withArt.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "gather" } } });
  const gather = withArt.html("indview");
  assert.ok(gather.includes('class="stack"'));
  assert.ok(gather.includes("url(icon/1230)"), "Veldspar's icon rides its delivery row");

  // With no client shared cache the spans are not emitted at all: the tables are
  // the list of names they were before there was any art.
  const noArt = await bootPanel({ art: { available: false, chrome: [], problem: "no client cache" } });
  await noArt.probe.pollEconomy();
  noArt.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "stock" } } });
  const bare = noArt.html("indview");
  assert.ok(!bare.includes("url(icon/"), "no icon is requested when there is no art");
  assert.ok(!bare.includes('class="ico"'), "and no empty square is drawn in its place");
  assert.ok(bare.includes("Tritanium"), "the name is still there");
  assert.ok(bare.includes("mineral"), "and so is the exact category");
  // Silent is the right behaviour and exactly why it has to be said once: a tab
  // with no pictures and no explanation reads as a tab that is broken.
  assert.ok(noArt.html("indfoot").includes("no item art"),
    "the footnote line says why there are no icons");
  assert.ok(noArt.html("indfoot").includes("no client cache"),
    "and repeats the manifest's own reason rather than guessing at one");
  assert.ok(!withArt.html("indfoot").includes("no item art"),
    "and says nothing about art when the art is there");
});

test("the rail filters and sorts without a round trip, and the table agrees with it", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  const before = panel.requests.length;

  panel.fire("indbody", "input", { id: "indq", value: "deep" });
  let rail = panel.html("indraillist");
  assert.ok(rail.includes("Deep Core Mining Inc."));
  assert.ok(!rail.includes("Ishukone Watch"), "the filter is applied to the rows");
  assert.equal(panel.requests.length, before, "filtering only rearranges what is on screen");

  // A system name is as good a handle as a corporation name.
  panel.fire("indbody", "input", { id: "indq", value: "malkalen" });
  assert.ok(panel.html("indraillist").includes("Ishukone Watch"));

  panel.fire("indbody", "input", { id: "indq", value: "" });
  panel.fire("indbody", "change", { id: "indsort", value: "stations" });
  const order = panel.probe.industryRailRows().map((row) => row.corporationName);
  assert.deepEqual(order,
    ["Deep Core Mining Inc.", "Ishukone Watch", "Zainou"],
    "sorted by station count, most first");

  // Pilots short puts the worst-off corporation at the top, and a corporation
  // with no pilots at the bottom rather than in the middle reading as zero.
  panel.fire("indbody", "change", { id: "indsort", value: "short" });
  assert.deepEqual(panel.probe.industryRailRows().map((row) => row.corporationName),
    ["Deep Core Mining Inc.", "Ishukone Watch", "Zainou"]);
  assert.equal(panel.requests.length, before);
});

test("the comparison table is the old band, opened on demand, and clicking it picks", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();

  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "compare" } } });
  const table = panel.html("indview");
  for (const heading of ["Corporation", "Stations", "Material units", "Supplied",
    "Product units", "Product value", "Ore in", "Building", "Built 24h", "Pilots short"]) {
    assert.ok(table.includes(heading), `the comparison keeps the "${heading}" column`);
  }
  assert.ok(table.includes("(nearest owned station)"),
    "an unregistered headquarters is still labelled as a guess");
  assert.ok(table.includes("1 stuck"));

  const before = panel.requests.length;
  panel.fire("indbody", "click", { 'tr[data-corp]': { dataset: { corp: "1000003" } } });
  await panel.settle();
  assert.equal(panel.probe.industryCorporationID, 1000003, "a row click picks that corporation");
  assert.equal(panel.probe.industryView, "overview",
    "and lands on it, rather than leaving you in the table you were comparing in");
  assert.ok(panel.requests.length > before, "picking is the one gesture that does fetch");
});

test("a corporation that owns no economy station is not an error", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-corp]': { dataset: { corp: "1000003" } } });
  // The pick refetches, and the payload answers `known: false` for that one.
  await panel.settle();
  const view = panel.html("indview");
  assert.ok(view.includes("owns no economy station"));
  assert.ok(!view.includes("errbox"), "and it is said as a fact, not as a fault");
});

test("neither half answering hides the tab and says why", async () => {
  const panel = await bootPanel({
    industry: () => ({
      ok: true, running: false, serverTime: 1, corporations: [], detail: null,
      reason: "the living economy is off -- set xeve.livingEconomyEnabled",
    }),
  });
  await panel.probe.pollEconomy();
  assert.equal(panel.node("indfoot").hidden, true);
  assert.equal(panel.node("indbody").hidden, true);
  assert.ok(panel.html("indmessage").includes("livingEconomyEnabled"));
});

test("the current unavailable contract still renders all nine faction rows", async () => {
  const panel = await bootPanel({
    industry: () => ({
      ok: true,
      running: false,
      serverTime: 1,
      reason: "the captured industry sources are unavailable",
      factions: [...FACTION_FIXTURE_NAMES].map(([factionID, factionName]) => ({
        factionID,
        factionName,
        state: "unavailable",
      })),
      detail: null,
    }),
  });
  await panel.probe.pollEconomy();
  assert.equal(panel.node("indbody").hidden, false);
  assert.equal((panel.html("indraillist").match(/data-faction=/g) || []).length, 9);
  assert.ok(panel.html("indraillist").includes("unavailable"));
  assert.ok(panel.html("indmessage").includes("sources are unavailable"));
});

test("faction rail preserves empty, warming, partial-offline and error states", async () => {
  const panel = await bootPanel({
    industry: options => {
      const payload = factionIndustryPayload(options);
      const states = ["empty", "warming", "partial-offline", "error"];
      payload.factions = payload.factions.map((row, index) => ({
        ...row,
        state: states[index % states.length],
      }));
      return payload;
    },
  });
  await panel.probe.pollEconomy();
  const rail = panel.html("indraillist");
  for (const state of ["empty", "warming", "partial-offline", "error"]) {
    assert.ok(rail.includes(state), state);
  }
});

// ---- the snapshot half -----------------------------------------------------
//
// `/api/industry` merges the bridge's live answer with industryOffline.js's read
// of the persisted rows, so this tab now has the second source the Universe tab
// has always had. What it still cannot get off disk is station stock -- that
// ledger is the market daemon's -- so the cases below are about the one thing
// that must never be drawn as a zero.

function snapshotPayload({ corporationID = 0 } = {}) {
  return {
    ...industryPayload({ corporationID }),
    source: "snapshot",
    stockAvailable: false,
    snapshot: {
      updatedAtMs: 1_699_999_988_000, ageMs: 12_000, stale: false,
      status: "complete", complete: true, generation: 41,
    },
    liveReason: "no handshake file",
  };
}

test("a stopped server ages the tab off the game store rather than blanking it", async () => {
  const panel = await bootPanel({ industry: snapshotPayload });
  await panel.probe.pollEconomy();
  assert.equal(panel.node("indbody").hidden, false, "the tab is drawn, not hidden");
  const message = panel.html("indmessage");
  assert.ok(message.includes("Game store snapshot"), "and it says where the numbers came from");
  assert.ok(message.includes("no handshake file"), "and why the live half is missing");
  assert.ok(message.includes("station stock is not persisted"),
    "and that the warehouse figures are the one thing missing");
});

test("everything the rows do carry is still drawn on a snapshot read", async () => {
  const panel = await bootPanel({ industry: snapshotPayload });
  await panel.probe.pollEconomy();
  // Ore, jobs and the build log come off the persisted rows, so they are real
  // numbers offline and must not be blanked with the stock.
  const view = plain(panel.html("indview"));
  assert.ok(view.includes("Ore in"), "the overview still counts what was mined");
  const rail = plain(panel.html("indraillist"));
  assert.ok(rail.includes("Ishukone Watch"), "the rail still lists corporations");
  assert.ok(rail.includes("building"), "with their job counts");
});

test("stock reads as unavailable rather than as an empty warehouse", async () => {
  const panel = await bootPanel({ industry: snapshotPayload });
  await panel.probe.pollEconomy();
  // 88,402 units is what the same payload shows live; offline the held figures
  // must not read 0, because a zero and a real empty warehouse are the same
  // three characters.
  const view = plain(panel.html("indview"));
  assert.ok(view.includes("&mdash;"), "the held figures are em-dashes");
  assert.ok(!view.includes("88402"), "and not the live total");
  assert.ok(panel.html("indmessage").includes("not persisted"), "with the reason said once");
  // And the rail's fill bar becomes the target it still knows, not a 0% bar.
  const rail = panel.html("indraillist");
  assert.ok(rail.includes("wanted"), "the rail says what is wanted");
  assert.ok(!rail.includes('class="bar '), "and draws no fill bar it cannot fill");
});

test("a live answer is unchanged by any of that", async () => {
  // The regression guard for the whole change: a payload with no `source` and no
  // `stockAvailable` is what every other caller sends, and it must still draw
  // the live numbers with no banner at all.
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  assert.equal(panel.html("indmessage"), "");
  const view = plain(panel.html("indview"));
  assert.ok(view.includes("88402"), "the live held figure is a number");
  assert.ok(!view.includes("&mdash;"), "and nothing is blanked");
});

test("the workspace pins the viewport, which is what stops it being one long scroll", async () => {
  const panel = await bootPanel();
  panel.probe.selectTab("economy");
  assert.equal(panel.body().classList.contains("economy"), true);
  panel.probe.selectTab("server");
  assert.equal(panel.body().classList.contains("economy"), false,
    "and lets go of the viewport on the way out");
});

// ---- the factory floor -----------------------------------------------------
//
// The Factory view is the client's own industry window: Blueprints, Facilities
// and Jobs behind one strip of filters. All three are cuts of the detail already
// in hand, so the cases below count requests as well as reading markup.

async function factoryPanel(tab) {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  if (tab) panel.fire("indbody", "click", { 'button[data-factab]': { dataset: { factab: tab } } });
  return panel;
}

function dailyHistoryPayload(options) {
  const payload = factionIndustryPayload(options);
  const { DAY_MS } = require("../../server/src/_secondary/industryHistory");
  const nowMs = 1_700_000_000_000;
  const state = { industryHistory: { onlineMs: 34.5 * DAY_MS,
    startedOnlineMs: 2.5 * DAY_MS, startedAtMs: nowMs - DAY_MS }, industryJobs: {},
    industryDailyTotals: {
      hulls: { factionID: 500001, onlineDay: 35, typeID: 587, activity: "manufacturing", units: 1600, jobs: 800 },
      modules: { factionID: 500001, onlineDay: 35, typeID: 2183, activity: "manufacturing", units: 1200, jobs: 12 },
      invention: { factionID: 500001, onlineDay: 35, typeID: 2183, activity: "invention", units: 999, jobs: 3 },
      copying: { factionID: 500001, onlineDay: 35, typeID: 2183, activity: "copying", units: 999, jobs: 2 },
      research: { factionID: 500001, onlineDay: 35, typeID: 2183, activity: "research_material", units: 999, jobs: 999 },
      expired: { factionID: 500001, onlineDay: 5, typeID: 587, activity: "manufacturing", units: 99999, jobs: 99999 },
      other: { factionID: 500010, onlineDay: 35, typeID: 587, activity: "manufacturing", units: 99, jobs: 7 },
    } };
  for (let i = 0; i < 800; i += 1) state.industryJobs[`LEI-${i+1}`] = {
    jobID: `LEI-${i+1}`, corporationID: 1000002, stationID: 60000001, productTypeID: 587,
    productQuantity: 2, status: "completed", activity: "manufacturing", completedAtMs: nowMs - DAY_MS + i,
  };
  // The same game-side projection used by /industry, with a one-row display
  // limit. Neither recent totals nor daily totals may derive from that page.
  const projected = require("../../server/src/space/npc/ambientTraffic/livingEconomyInspector").getIndustryProjection({
    state, enabled: true, catalog: { STATIONS: [{ stationID: 60000001, systemID: 30002780,
      corporationID: 1000002, factionID: 500001, production: { manufacturing: {} } }],
      GOODS: [{ typeID: 587, name: "Rifter", category: "ship", priceAnchor: 1 }], CATEGORY: {},
      getGood: id => id === 587 ? { typeID: 587, name: "Rifter", category: "ship", priceAnchor: 1 } : null,
      getStation: () => ({ stationID: 60000001, corporationID: 1000002 }), getTargetQuantity: () => 0 },
    industry: { getStationCorporationID: station => station.corporationID, getStatus: () => ({ jobsCompleted: 800 }) },
    resolveCorporationAffiliation: corporationID => ({ corporationID, factionID: 500001, factionName: "Caldari State" }),
  }, { nowMs, factionID: options.factionID, corporationID: options.corporationID, buildLogLimit: 1 });
  payload.industryHistory = projected.industryHistory;
  const faction = payload.factions.find(row => row.factionID === 500001);
  const actual = projected.factions.find(row => row.factionID === 500001);
  faction.unitsBuiltLastDay = actual.unitsBuiltLastDay;
  faction.jobsBuiltLastDay = actual.jobsBuiltLastDay;
  if (payload.detail && options.factionID === 500001) payload.detail.built = projected.detail.built;
  return payload;
}

test("Factory shows 30 online days from the real projection and keeps full last-day counts", async () => {
  const panel = await bootPanel({ industry: dailyHistoryPayload });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  const html = plain(panel.html("factable"));
  const days = [...html.matchAll(/data-online-day="(\d+)"/g)].map(match => Number(match[1]));
  assert.deepEqual(days, Array.from({length:30},(_,index)=>35-index));
  assert.match(html, /data-online-day="35"[^]*?class="num">2800<\/td><td class="num">817<\/td>/);
  assert.match(html, /data-online-day="34"[^]*?class="num">0<\/td><td class="num">0<\/td>/,
    "an empty day inside known coverage is zero");
  for (const text of ["Caldari State", "all factories", "current, still in progress", "offline time",
    "Totals since", "research is not included", "full detail for 24 hours", "daily totals for 30 online days"])
    assert.ok(html.includes(text), text);
  assert.ok(!html.includes("500 for 30 days") && !panel.html("factabs").includes("500 for 30 days"));
  assert.ok(!/undefined|NaN/.test(html));
  assert.ok(panel.html("indhead").includes("Built, last 24 h"));
  assert.ok(panel.html("indhead").includes("800 jobs"), "800 completions survive a one-row build-log page");
  assert.equal(panel.probe.industryData.detail.built.length, 1);
  const requests = panel.requests.length;
  panel.fire("indbody", "input", { id: "facq", value: "does not match any job" });
  assert.match(plain(panel.html("factable")), /data-online-day="35"[^]*?class="num">2800<\/td><td class="num">817<\/td>/,
    "a recent-job text filter does not change faction history");
  assert.equal(panel.requests.length, requests, "daily history uses data already in the Industry answer");
  panel.fire("indbody", "click", { 'button[data-indcorp]': { dataset: { indcorp: "1000002" } } });
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.equal(panel.probe.industryCorporationID,1000002);
  assert.match(plain(panel.html("factable")), /data-online-day="35"[^]*?class="num">2800<\/td><td class="num">817<\/td>/,
    "a corporation drill-down still labels and shows the whole faction");
  panel.fire("indbody", "click", { 'button[data-faction]': { dataset: { faction: "500010" } } });
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.ok(panel.html("factable").includes("Guristas Pirates"));
  assert.match(plain(panel.html("factable")), /data-online-day="35"[^]*?class="num">99<\/td><td class="num">7<\/td>/);
});

test("Factory starts daily coverage at the upgrade and marks a partial first day", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    const { DAY_MS, projectIndustryHistory } = require("../../server/src/_secondary/industryHistory");
    payload.industryHistory = projectIndustryHistory({ industryHistory: { onlineMs: 4.5 * DAY_MS,
      startedOnlineMs: 2.5 * DAY_MS, startedAtMs: 1_700_000_000_000 }, industryDailyTotals: {} });
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  const html = panel.html("factable");
  assert.deepEqual([...html.matchAll(/data-online-day="(\d+)"/g)].map(match=>Number(match[1])), [5,4,3]);
  assert.ok(html.includes("partial coverage"));
  assert.ok(!html.includes('data-online-day="2"'), "no invented totals before upgrade");
});

test("Factory reports omitted offline daily rows and legacy payloads as unavailable", async () => {
  for (const history of [undefined, { available:false, reason:"industry daily total rows were not loaded", dailyTotals:[] }]) {
    const panel = await bootPanel({ industry: options => {
      const payload=factionIndustryPayload(options);payload.source="snapshot";payload.industryHistory=history;return payload;
    } });
    await panel.probe.pollEconomy();
    panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
    const html=panel.html("factable");
    assert.ok(html.includes("Daily totals are unavailable"));
    assert.ok(!html.includes("data-online-day"), "missing rows cannot claim zero production");
    if(history)assert.ok(html.includes(history.reason));
  }
});

test("Factory job rows show a copy's frozen installation quote and paid amount through the real projection", async () => {
  const { projectIndustryJob } = require("../../server/src/space/npc/ambientTraffic/livingEconomyInspector");
  const nowMs = 1_700_000_000_000;
  const savedQuote = { totalCost: 137.42, cost: 100, tax: 12.42, sccSurcharge: 25 };
  // The panel formats ISK in the host locale (137,42 in en-ZA), so the expectation does too.
  const fee = (137.42).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const savedReceipt = { receiptID: "faction-copy-installation:paid-copy", jobID: "paid-copy",
    corporationID: 1000002, stationID: 60000001, amountISK: 137.42, paidAtMs: nowMs - 1000 };
  const copy = { jobID: "paid-copy", status: "running", activity: "copying", activityGroup: "science",
    corporationID: 1000002, stationID: 60000001, systemID: 30002780, pilotName: "Copy worker",
    blueprintName: "Hammerhead I Blueprint", productTypeID: 2183, productTypeName: "Hammerhead I",
    runs: 10, productQuantity: 0, createdAtMs: nowMs - 1000, startedAtMs: nowMs - 1000,
    endsAtMs: nowMs + 120_000, installationQuote: savedQuote, installationReceipt: savedReceipt };
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    if (payload.detail) {
      payload.detail.building = [projectIndustryJob(copy, nowMs), projectIndustryJob({ ...copy,
        jobID: "unpaid-copy", status: "reserving", installationReceipt: undefined, startedAtMs: 0, endsAtMs: 0,
        lastError: "waiting-for-copy-installation-ISK: needs 137.42, wallet 5, spendable 0, emergency 5" }, nowMs)];
      payload.detail.built = [projectIndustryJob({ ...copy, status: "completed", completedAtMs: nowMs - 500 }, nowMs),
        projectIndustryJob({ ...copy, jobID: "legacy-copy", status: "completed", completedAtMs: nowMs - 500,
          installationQuote: undefined, installationReceipt: undefined }, nowMs)];
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  const rows = panel.html("factable").match(/<tr>.*?<\/tr>/g) || [];
  const paid = rows.filter(row => row.includes(`paid ${fee} ISK`));
  assert.equal(paid.length, 2, "both the running copy and its completed history show payment");
  for (const row of paid) assert.ok(row.includes(`Installation quote ${fee} ISK`));
  const held = rows.find(row => row.includes("waiting-for-copy-installation-ISK"));
  assert.ok(held.includes(`Installation quote ${fee} ISK`), "the unpaid copy shows its frozen fee too");
  assert.ok(held.includes("spendable 0, emergency 5"));
  assert.ok(!held.includes(`paid ${fee} ISK`), "a quote does not claim payment");
  assert.ok(!held.includes('class="bar'), "an unpaid copy has no countdown");
  assert.equal(rows.filter(row => row.includes("Installation quote")).length, 3,
    "a grandfathered copy without fee records has no fabricated quote or payment");
  assert.ok(!panel.html("factable").includes("undefined") && !panel.html("factable").includes("NaN"));
  const projected = projectIndustryJob(copy, nowMs);
  assert.deepEqual(projected.installationQuote, savedQuote);
  assert.deepEqual(projected.installationReceipt, savedReceipt);
  projected.installationQuote.totalCost = 1;
  projected.installationReceipt.amountISK = 1;
  assert.equal(savedQuote.totalCost, 137.42, "projection cannot mutate the saved quote");
  assert.equal(savedReceipt.amountISK, 137.42, "projection cannot mutate the saved receipt");
});

test("the blueprint list is the client's, with the two facts the client never has to state", async () => {
  const panel = await factoryPanel("blueprints");
  const before = panel.requests.length;
  assert.ok(panel.html("factabs").includes('data-factab="blueprints" aria-selected="true"'));
  const list = panel.html("factable");
  for (const heading of ["Blueprint", "ME &rarr; 8", "TE &rarr; 16", "Runs left", "Activities", "Location"]) {
    assert.ok(list.includes(heading), `the list carries the "${heading}" column`);
  }
  // Efficiency is progress to the research target, green on arrival.
  assert.ok(list.includes('class="v done">8<'), "an ME8 original has arrived");
  assert.ok(list.includes('class="v done">16<'), "and so has TE16");
  assert.ok(list.includes('class="eff assumed"'),
    "an original the economy invented is dimmed, because its ME6 is an assumption");
  assert.ok(list.includes("assumed original"), "and says so in words");
  assert.ok(!list.includes('class="eff assumed"><span class="g">&#9670;</span><span class="col"><span class="v done">'),
    "a real original is never dimmed");
  // The activity strip: lit for what it can take, amber for what it is inside.
  assert.ok(list.includes('class="a now" title="Copying"'), "the original being copied lights Copying amber");
  assert.ok(list.includes('class="a now" title="Manufacturing"'), "the copy on the line lights Manufacturing");
  assert.ok(list.includes('class="a no" title="Invention'), "invention is drawn dark");
  // Runs: infinite on an original, a number on a copy, amber when nearly out.
  assert.ok(list.includes("&infin;"));
  assert.ok(list.includes('class="low">2<'), "a copy at two runs left is flagged");
  assert.ok(list.includes("Ohkunen IX - Moon 2"), "location is a column, because one original feeds many stations");
  assert.ok(list.includes("url(icon/621)"), "the art is the product's");
  assert.ok(list.includes('class="ico bp bpc"'), "a copy carries the corner tick");
  assert.ok(!list.includes("undefined"));
  assert.ok(!list.includes("NaN"));
  assert.equal(panel.requests.length, before, "switching list costs no request");
});

test("the filter strip narrows the list under it and nothing else", async () => {
  const panel = await factoryPanel("blueprints");
  const before = panel.requests.length;
  assert.ok(panel.html("facbar").includes('id="fackind"'), "the blueprint list offers originals-or-copies");
  panel.fire("indbody", "change", { id: "fackind", value: "copy" });
  let list = panel.html("factable");
  assert.ok(!list.includes("&infin;"), "no original is left in the list");
  assert.ok(list.includes('class="low">2<'));
  panel.fire("indbody", "change", { id: "facstation", value: "60000002" });
  list = panel.html("factable");
  assert.ok(list.includes(">12<"), "the copy at Ohkunen stays");
  assert.ok(!list.includes('class="low">2<'), "the one at Malkalen goes");
  panel.fire("indbody", "input", { id: "facq", value: "warrior" });
  assert.ok(panel.html("factable").includes("No blueprint matches that."));
  panel.fire("indbody", "change", { id: "fackind", value: "all" });
  panel.fire("indbody", "change", { id: "facstation", value: "0" });
  assert.ok(panel.html("factable").includes("Warrior II Blueprint"), "text alone finds it again");
  // The same box narrows the Jobs list, by product, blueprint or installer.
  panel.fire("indbody", "click", { 'button[data-factab]': { dataset: { factab: "jobs" } } });
  panel.fire("indbody", "input", { id: "facq", value: "ashan" });
  const jobs = panel.html("factable");
  assert.ok(jobs.includes("Ashan Tenkiro"));
  assert.ok(!jobs.includes("Warrior II"), "the corporation-line job is filtered out");
  panel.fire("indbody", "input", { id: "facq", value: "" });
  panel.fire("indbody", "change", { id: "facjobs", value: "history" });
  const history = panel.html("factable");
  assert.ok(history.includes("Build log"));
  assert.ok(!history.includes("Building now"), "history alone hides the running jobs");
  assert.ok(history.includes("Kestrel"));
  assert.equal(panel.requests.length, before, "none of that asked the server");
});

test("facilities is a group-by of the jobs over the stations, and admits what it cannot count", async () => {
  const panel = await factoryPanel("facilities");
  const list = panel.html("factable");
  for (const heading of ["Facility", "Sec", "Running", "Stuck", "Built 24h", "Blueprints", "Next off"]) {
    assert.ok(list.includes(heading), `the list carries the "${heading}" column`);
  }
  assert.ok(!list.includes("lines"), "no lines-free column: the economy has no such cap to draw");
  assert.ok(list.includes("Malkalen V - Moon 3"));
  assert.ok(list.includes('class="sec lo">0.3'), "Ohkunen is coloured as low security");
  // Malkalen has both jobs: one running, one overdue and stuck.
  assert.ok(list.includes('class="num okv">2<'), "two jobs at Malkalen");
  assert.ok(list.includes('class="num badv">1<'), "one of them stuck");
  assert.ok(list.includes("00:14:00"), "and the next one off is the running one, not the overdue one");
  assert.ok(list.includes(">idle<"), "a station holding blueprints and building nothing reads idle");
  assert.ok(!panel.html("facbar").includes('id="facactivity"'),
    "the activity dropdown is not offered where it means nothing");
});

test("facilities name selected factories, reserve-only docks and unselected owned stations", async () => {
  const stations = [
    { stationID: 60012862, name: "A-1CON selected", facilityAvailable: true, reserveBase: true, manufacturerCount: 5,
      industryEligibilityReason: "SELECTED_EXTRA_FACTORY" },
    { stationID: 60012556, name: "6NJ8-V reserve", facilityAvailable: false, reserveBase: true,
      industryEligibilityReason: "SELECTED_RESERVE_DOCK" },
    { stationID: 60012865, name: "WY-9LL unselected", facilityAvailable: false, reserveBase: false,
      industryEligibilityReason: "NOT_SELECTED_FOR_INDUSTRY" },
  ];
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    if (payload.detail) payload.detail.stations = stations;
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  panel.fire("indbody", "click", { 'button[data-factab]': { dataset: { factab: "facilities" } } });
  const list = panel.html("factable");
  for (const text of ["A-1CON selected", "Factory / reserve base", "selected extra factory", "6NJ8-V reserve",
    "Reserve base", "selected reserve dock", "WY-9LL unselected", "Not selected", "not selected for industry", "Manufacturers"]) {
    assert.ok(list.includes(text), text);
  }
  assert.match(list, /A-1CON selected[\s\S]*?<td class="num">5<\/td>/, "the assigned workforce is visible at the new factory");
});

test("an older bridge without the blueprint list says so instead of drawing an empty library", async () => {
  const panel = await bootPanel({
    industry: (options) => {
      const payload = industryPayload(options);
      if (payload.detail) delete payload.detail.blueprints;
      return payload;
    },
  });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  panel.fire("indbody", "click", { 'button[data-factab]': { dataset: { factab: "blueprints" } } });
  assert.ok(panel.html("factable").includes("predates the blueprint list"));
});

// ---- links in and out -----------------------------------------------------

test("an old link to the Industry tab lands on Economy", async () => {
  const panel = await bootPanel();
  panel.probe.selectTab("industry");
  assert.equal(panel.app.shell.tab, "economy");
  assert.equal(panel.node("ws-economy").hidden, false);
});

test("Losses is not an Economy view any more; Shortfalls links to them in Conflict", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  assert.ok(!panel.html("indsubnav").includes("Losses"), "the view moved to Conflict");
  assert.ok(!panel.html("indsubnav").includes("today"), "and so did its count");

  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "short" } } });
  const view = panel.html("indview");
  assert.match(view, /data-conflict-corp="1000002"[^>]*>Its losses in Conflict/, view);
  assert.match(panel.html("indview"), /Losses awaiting replacement/);

  const before = panel.requests.length;
  panel.fire("indbody", "click", { "[data-conflict-corp]": { dataset: { conflictCorp: "1000002" } } });
  await panel.settle();
  await panel.settle();
  assert.equal(panel.app.shell.tab, "conflict", "the link opens Conflict");
  assert.equal(panel.app.losses.lossFilter.corp, 1000002, "narrowed to that corporation");
  const asked = panel.requests.slice(before);
  assert.ok(asked.includes("api/industry?corporationID=1000002"),
    "whose losses and demands come off its own industry detail: " + asked.join(", "));
  assert.ok(!asked.includes("api/losses"), "not the unjoined cluster list");
});

test("a delivery names its pilots, its fleet and its corporation as links", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "gather" } } });
  const html = panel.html("indview");
  assert.match(html, /data-ent="pilot:a-1"[^>]*>Ashan Tenkiro/, html);
  assert.match(html, /data-ent="fleet:f-1"/);
  assert.match(html, /data-ent="corp:1000002"[^>]*>Ishukone Watch/);
  assert.equal(clickMention(panel.listeners, html, "fleet"), "fleet:f-1");
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.equal(panel.app.inspector.inspectorCurrent().id, "f-1");
});

test("a corporation in the comparison table opens in the inspector without picking it", async () => {
  const panel = await bootPanel();
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "compare" } } });
  assert.match(panel.html("indview"), /data-ent="corp:1000003"/);
  panel.fire("indbody", "click", {
    "[data-ent]": { dataset: { ent: "corp:1000003" } },
    "tr[data-corp]": { dataset: { corp: "1000003" } },
  });
  assert.equal(panel.probe.industryCorporationID, 1000002, "a mention is not a pick");
});

test("the source line says which half answered, and a head pill no longer claims live on a snapshot", async () => {
  const live = await bootPanel();
  await live.probe.pollEconomy();
  live.app.economy.renderEconomySource();
  assert.ok(live.html("econsrc").includes('srcpill live">live</span> from the server, read'), live.html("econsrc"));
  assert.ok(live.html("econsrc").includes("the server's copy is 00:00:02 old"));
  assert.ok(live.html("indhead").includes('srcpill live'));

  const snap = await bootPanel({ industry: snapshotPayload });
  await snap.probe.pollEconomy();
  snap.app.economy.renderEconomySource();
  const line = snap.html("econsrc");
  assert.ok(line.includes('srcpill snap">snapshot') && line.includes("00:00:12 old"), line);
  assert.ok(line.includes("Station stock is not persisted"), "and says what the snapshot lacks");
  assert.ok(snap.html("indhead").includes('srcpill snap'), "the head says snapshot too");
  assert.ok(!snap.html("indhead").includes("live from the server"));
});

// ---- the Requests view ------------------------------------------------------

function requestRow(overrides) {
  return {
    requestID: "r", kind: "replacement", requestClass: "replacement", factionID: 500001,
    typeID: 587, typeName: "Rifter", requestedQuantity: 1, deliveredQuantity: 0,
    remainingQuantity: 1, sourceStationID: 0, sourceStationName: null, sourceSystemName: null,
    destinationStationID: 60000001, destinationStationName: "Malkalen V - Moon 3",
    destinationSystemName: "Malkalen", corporationID: 1000002,
    corporationName: "Ishukone Watch", status: "awaiting_freight", blocker: null,
    createdAtMs: 0, ageMs: 3 * 3_600_000, blockedSinceMs: 0,
    assignment: { state: "unassigned", reason: "NO_ASSIGNMENT_RECORDED", count: 0, items: [] },
    ...overrides,
  };
}

function requestsBlock() {
  const kind = (total, extra = {}) => ({
    state: "available", reason: null, total, shown: total, more: 0, unassigned: 0, blocked: 0, ...extra,
  });
  const rows = [
    requestRow({
      requestID: "replacement:RD-1:2046", typeID: 2046, typeName: "Light Missile Launcher",
      status: "blocked_inputs", blocker: "PRODUCTION_INPUT_STOCK_EXHAUSTED",
      assignment: { state: "unassigned", reason: "PRODUCTION_INPUT_STOCK_EXHAUSTED", count: 0, items: [] },
    }),
    requestRow({
      requestID: "replacement:RD-1:587", status: "in_production",
      sourceStationName: "Oipo II - Moon 21", sourceSystemName: "Oipo",
      assignment: {
        state: "assigned", reason: null, count: 1,
        items: [{ kind: "industry_job", jobID: "IJ-1", status: "running", pilotName: "Anen Osobnyk",
          stationName: "Oipo II - Moon 21", endsAtMs: 0 }],
      },
    }),
    requestRow({
      requestID: "replacement:input:RD-1:2046:35", kind: "production_input", requestClass: "replacement",
      typeID: 35, typeName: "Pyerite", outputTypeName: "Light Missile Launcher",
      requestedQuantity: 300, deliveredQuantity: 0, remainingQuantity: 300, status: "blocked_inputs",
      blocker: "PRODUCTION_INPUT_STOCK_EXHAUSTED",
      assignment: {
        state: "assigned", reason: null, count: 1,
        items: [{ kind: "mining_mission", missionID: "MM-1", missionState: "found", phase: "mining",
          missionSystemName: "Sarekuwa", flightID: "flight-4", crewState: "joined",
          crew: { family: "miner", crewSize: 3, corporationName: "Caldari Mining Company",
            pilots: [{ name: "Dale Mercer" }, { name: "Isa Kohl" }] } }],
      },
    }),
    requestRow({
      requestID: "stock:stock:60000001:587:36", kind: "production_input", requestClass: "stock",
      typeID: 36, typeName: "Mexallon", outputTypeName: "Rifter", requestedQuantity: 90,
      deliveredQuantity: 0, remainingQuantity: 90, status: "blocked_inputs",
      blocker: "PRODUCTION_INPUT_STOCK_EXHAUSTED",
      assignment: {
        state: "unassigned", reason: "PRODUCTION_INPUT_STOCK_EXHAUSTED", count: 1,
        items: [{ kind: "mining_demand", demandID: "98190101:1232", oreTypeName: "Kernite",
          carrying: false, reason: "AWAITING_MISSION_CLAIM" }],
      },
    }),
    requestRow({
      requestID: "mining:98190101:1231", kind: "mining", requestClass: "ice", typeID: 16262,
      typeName: "White Glaze", requestedQuantity: 900, remainingQuantity: 900, status: "mission_planning",
      blocker: "NO_SUPPLIED_MINER_AND_ESCORT",
      assignment: {
        state: "unassigned", reason: "NO_SUPPLIED_MINER_AND_ESCORT", count: 1,
        items: [{ kind: "mining_mission", missionID: "MM-2", missionState: "found", phase: "planning",
          flightID: null, carrying: false }],
      },
    }),
    requestRow({
      requestID: "freight:LEF-1", kind: "freight", requestClass: "faction_logistics", typeID: 1230,
      typeName: "Veldspar", requestedQuantity: 40500, remainingQuantity: 40500, status: "in_transit",
      sourceStationName: "Haajinen XII - Moon 9",
      assignment: {
        state: "assigned", reason: null, count: 1,
        items: [{ kind: "freight_job", jobID: "LEF-1", status: "in_transit", flightID: "flight-9",
          crewState: "joined", sourceStationName: "Haajinen XII - Moon 9",
          crew: { family: "convoy", crewSize: 3, pilots: [{ name: "Alikatsen Brettirdur" }] } }],
      },
    }),
    requestRow({
      requestID: "procurement:1", kind: "procurement", requestClass: "market", typeID: 16272,
      typeName: "Heavy Water", requestedQuantity: 9600, deliveredQuantity: 600, remainingQuantity: 9000,
      status: "open_buy_order",
      assignment: { state: "not_assigned_by_design", reason: "MARKET_ORDER_FILLED_BY_ANY_SELLER",
        count: 0, items: [] },
    }),
  ];
  const kinds = {
    replacement: kind(2, { unassigned: 1, blocked: 1 }),
    production_input: kind(2, { blocked: 2, state: "partial",
      reason: "stock-class inputs: stock-class input rows are computed in memory each pulse and are not persisted" }),
    campaign: kind(0),
    mining: kind(120, { shown: 1, more: 119, unassigned: 120 }),
    freight: kind(1),
    procurement: kind(1),
  };
  return {
    contract: 1, limitPerKind: 50, corporationID: null, total: 126, shown: rows.length, more: 119,
    kinds, rows, unattributedRows: 118, unattributedByKind: { procurement: 118 },
    satisfiedInputsHidden: 4, joins: { missions: "joined", crews: "joined" }, nowMs: Date.now(),
  };
}

function requestsPayload(options) {
  const payload = factionIndustryPayload(options);
  if (payload.detail && payload.detail.factionID === 500001) payload.detail.requests = requestsBlock();
  return payload;
}

test("pirate Requests show autonomous trips, their crews and the latest faction blockers without another read", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = requestsPayload(options);
    if (payload.detail && payload.detail.factionID === 500020) {
      payload.detail.requests = requestsBlock();
      payload.detail.requests.pirateSupply = { available: true, total: 55, more: 54, partial: true,
        wingLimit: null, globalWingLimit: null, activeWings: 55, deposits: [
          { typeID: 1230, typeName: "Veldspar", systemName: "Home <script>", remainingVolumeM3: 10000,
            originalVolumeM3: 20000, status: "available" },
          { typeID: 1227, typeName: "Omber", systemName: "Isogen home", remainingVolumeM3: 0,
            originalVolumeM3: 6000, status: "renewing", renewInMs: 86400000 },
        ],
        recordedAtMs: Date.now() - 1000,
        attempts: [{ mode: "supply", atMs: Date.now() - 1000, launched: 1, blockers: [
          "MISSING_SUPPLIED_CREW", "MISSING_ESCORT", "NO_ADMITTED_SITE", "NO_LEGAL_PATH", "SITE_OCCUPIED", "CAP_REACHED",
        ] }],
        rows: [{ mode: "proactive", typeID: 1230, typeName: "Veldspar", flightID: "miner-1",
          sourceSystemName: "A site <script>", status: "rendezvous", requestedQuantity: 2900,
          rendezvousStationName: "Meeting berth", jumps: 2, workDurationMs: 1800000,
          assignment: { items: [
            { flightID: "miner-1", crewState: "joined", crew: { family: "miner", crewSize: 1, pilots: [{ name: "Miner One" }] } },
            { flightID: "guard-1", crewState: "joined", crew: { family: "escort", crewSize: 1, pilots: [{ name: "Guard One" }] } },
          ] } }],
      };
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-faction]': { dataset: { faction: "500020" } } });
  await panel.settle();
  const before = panel.requests.length;
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  assert.equal(panel.requests.length, before);
  const notes = plain(panel.html("reqnotes"));
  for (const text of ["Autonomous pirate mining", "55 active trips", "54 more not listed",
    "corporation coverage is partial", "Latest faction attempts", "Factory supply", "Proactive reserve",
    "missing supplied crew", "missing escort", "no admitted site", "no legal path", "site occupied", "trip cap reached",
    "Veldspar", "Miner One", "Guard One", "2900 requested", "A site &lt;script&gt;"]) assert.ok(notes.includes(text), text);
  // Owner decision, 14 Oct 2026: no trip caps; show actual active counts without old default ceilings.
  for (const text of ["no trip caps", "55 wings active worldwide", "Backup home deposits", "Home &lt;script&gt;", "24 real hours after depletion",
    "renews in ", "Omber", "2 jumps", "Meet at Meeting berth"]) assert.ok(notes.includes(text), text);
  assert.ok(!notes.includes("<script>"));
  assert.ok(!notes.includes("undefined") && !notes.includes("NaN"));
  assert.ok(!notes.includes("wing limit") && !notes.includes("of 20"));
  panel.probe.industryData.detail.requests.pirateSupply.wingLimit = 6;
  panel.probe.renderIndustry();
  assert.match(plain(panel.html("reqnotes")), /older capture with trip caps/);
  delete panel.probe.industryData.detail.requests.pirateSupply;
  panel.probe.renderIndustry();
  assert.match(panel.html("reqnotes"), /not recorded in this capture/);
});

test("Requests show the faction's PI operators, planets and lane stock with their blockers", async () => {
  const monitor = require("../../server/src/_secondary/planetaryOperators/monitor");
  const lane = (planetID, laneIndex, typeID, extra = {}) => ({ laneID: `500001:${planetID}:${laneIndex}`, factionID: 500001,
    planetID, lane: laneIndex, planetTypeID: 11, systemID: 30000001, berthStationID: 60000001, typeID, available: 12,
    capUnits: 60, produced: 30, picked: 18, staffed: true, operatorKey: "allocation:500001:shuttle:0", ...extra });
  const section = monitor.section({ factionID: 500001, nowMs: Date.now(),
    names: { stationName: () => "Berth <script>", planetName: id => `Planet ${id}` },
    lanes: [lane(1, 0, 2463), lane(1, 1, 2463, { lastBlocker: "PI_LANE_FULL" }),
      lane(2, 0, 2329, { retired: true, staffed: false, operatorKey: "allocation:500001:shuttle:1" })],
    report: { lastPassAtMs: Date.now() - 2000, config: { operatorsPerFaction: 2 }, plan: { plannedAtMs: Date.now() - 2000,
      requested: 2, shortfall: 0, blocker: null, idleLanes: 0, missingNames: [], planets: [],
      blocked: [{ typeID: 2463, name: "Nanites", blocker: "PI_LANES_EXHAUSTED" }],
      operators: [{ operatorKey: "allocation:500001:shuttle:0", flightID: "s0", staffed: true, blocker: null },
        { operatorKey: "allocation:500001:shuttle:1", flightID: "s1", staffed: false, blocker: "PI_OPERATOR_TASK_HOLD" }] } } });
  const panel = await bootPanel({ industry: options => {
    const payload = requestsPayload(options);
    if (payload.detail && payload.detail.requests) payload.detail.requests.planetaryOperators = section;
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-faction]': { dataset: { faction: "500001" } } });
  await panel.settle();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  const notes = plain(panel.html("reqnotes"));
  for (const text of ["Planetary operators", "2 of 2 operators", "3 lanes", "36 units on planets",
    "working", "on a one-hour task hold", "Planet 1", "12 / 60", "full; waiting for a hauler",
    "retired; holding goods for a hauler", "Not covered: Nanites (every planet lane is already busy)",
    "Berth &lt;script&gt;", "until a faction hauler collects them"]) assert.ok(notes.includes(text), text);
  assert.ok(!notes.includes("<script>"));
  assert.ok(!notes.includes("undefined") && !notes.includes("NaN"));
  panel.probe.industryData.detail.requests.planetaryOperators = { available: false, reason: "No economy pulse yet." };
  panel.probe.renderIndustry();
  assert.match(panel.html("reqnotes"), /Planetary operators: No economy pulse yet\./);
});

test("#297: a mining request says what last landed, though its own count restarts at 0", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = requestsPayload(options);
    const serverNow = payload.serverTime || Date.now();
    const row = payload.detail?.requests?.rows?.find(entry => entry.requestID === "mining:98190101:1231");
    if (row) Object.assign(row, { lastDelivery: { atMs: serverNow - 2 * 3_600_000 - 5 * 60_000, units: 990_000 },
      recentDeliveries: { count: 3, units: 2_970_000, windowMs: 86_400_000 } });
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  const table = plain(panel.html("reqtable"));
  assert.match(table, /last delivered 990000 at \d\d:\d\d \(2h 0[45]m ago\) &middot; 3 deliveries, 2970000 units in 24 h/);
  assert.equal((table.match(/last delivered/g) || []).length, 1, "only the row with a delivery says so");
});

test("#330: an order that fell back to the plain grade names both grades", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = requestsPayload(options);
    const row = payload.detail?.requests?.rows?.find(entry => entry.requestID === "mining:98190101:1231");
    if (row) Object.assign(row, { requestClass: "ore", typeID: 22, typeName: "Zeolites",
      gradeFallback: { fromTypeID: 46280, fromTypeName: "Brimful Zeolites", requestedUnits: 900 } });
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  const table = plain(panel.html("reqtable"));
  assert.ok(table.includes("Brimful Zeolites, mining Zeolites"), table);
  assert.equal((table.match(/, mining /g) || []).length, 1, "only the fallen-back row names two grades");
  panel.fire("indbody", "input", { id: "reqq", value: "brimful" });
  assert.ok(plain(panel.html("reqtable")).includes("Brimful Zeolites, mining Zeolites"),
    "the filter finds the order by the grade it asked for");
});

test("the requests view lists what is wanted, where, by whom, and who is carrying it", async () => {
  const panel = await bootPanel({ industry: requestsPayload });
  await panel.probe.pollEconomy();
  assert.ok(panel.html("indsubnav").includes("Deliveries"), "the view has a tab");
  assert.ok(panel.html("indsubnav").includes(">126</span>"), "with its open count on it");
  const before = panel.requests.length;
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  assert.equal(panel.probe.industryView, "requests");
  assert.equal(panel.requests.length, before, "switching to it costs no request");

  const strip = plain(panel.html("reqstrip"));
  assert.ok(strip.includes("Replacements"));
  assert.ok(strip.includes("Buy orders"));
  assert.ok(strip.includes("119 more not listed"), "the cap is stated on the kind it cut");
  assert.ok(strip.includes("not persisted"), "an unavailable half says why");

  const table = plain(panel.html("reqtable"));
  for (const heading of ["Request", "Quantity", "From", "To", "Requested by", "Status", "Age", "Assignment"]) {
    assert.ok(table.includes(">" + heading + "<") || table.includes(">" + heading), heading);
  }
  // Item, quantity, place, requester.
  assert.ok(table.includes("Light Missile Launcher"));
  assert.ok(table.includes("<b>300</b> left"));
  assert.ok(table.includes("Malkalen V - Moon 3"));
  assert.ok(table.includes("Ishukone Watch"));
  assert.ok(table.includes("for Light Missile Launcher"), "an input names what it is for");
  // Status and the blocker in words.
  assert.ok(table.includes("blocked inputs"));
  assert.ok(table.includes("no faction stock to haul"));
  // A build carries the hull: the Manufacturer is named.
  assert.ok(table.includes("build IJ-1"));
  assert.ok(table.includes("Anen Osobnyk"));
  // A mission with a miner names the flight's pilots; one without says so.
  assert.ok(table.includes("mission MM-1"));
  assert.ok(table.includes("Dale Mercer, Isa Kohl"));
  assert.ok(table.includes("+1 more"), "a crew larger than the names says how many were left out");
  assert.ok(table.includes("mission MM-2"));
  assert.ok(table.includes("mining demand 98190101:1232"), "a demand raised for an input is context");
  assert.ok(table.includes("no mission has claimed it yet"));
  assert.ok(table.includes("no supplied miner and escort is available"));
  assert.ok(table.includes("no flight yet"));
  // Freight names the hauler's crew.
  assert.ok(table.includes("haul LEF-1"));
  assert.ok(table.includes("Alikatsen Brettirdur"));
  // A market order says it has no assignment by design.
  assert.ok(table.includes("not assigned by design"));
  assert.ok(table.includes("600 of 9600 filled"));
  assert.ok(table.includes('class="warnv">unassigned</span>'));
  assert.ok(/03:00:0\d/.test(table), "the age is the request's own");

  const notes = panel.html("reqnotes");
  assert.ok(notes.includes("118 buy orders belong to corporations outside the nine factions"));
  assert.ok(notes.includes("Each kind lists at most 50 rows"));
  assert.ok(!table.includes("undefined") && !table.includes("NaN"), "every field resolves");
});

test("mining requests explain their actual next-stop, cargo, route and pirate ownership waits", async () => {
  const reasons = ["NO_DOCKED_MINER", "MINER_FINISHING_HOME_TRIP", "MINER_HOLD_NOT_EMPTY",
    "NO_ROUTE_TO_DUTY_SYSTEM", "DEDICATED_PIRATE_MINER", "ICE_KIT_NOT_IN_STOCK"];
  const panel = await bootPanel({ industry: options => {
    const payload = requestsPayload(options);
    if (payload.detail?.requests) {
      const template = payload.detail.requests.rows.find(row => row.kind === "mining");
      payload.detail.requests.rows = reasons.map((reason, i) => ({ ...template, requestID: `wait-${i}`,
        blocker: reason, assignment: { state: "unassigned", reason, count: 0, items: [] } }));
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  const html = plain(panel.html("reqtable"));
  for (const text of ["no empty miner wing is docked and free", "after unloading at its next stop",
    "still has cargo to unload", "no permitted route", "dedicated pirate wings", "ice equipment is missing"]) {
    assert.ok(html.includes(text), text);
  }
});

test("the request filters narrow the listed rows and ask the server nothing", async () => {
  const panel = await bootPanel({ industry: requestsPayload });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  const before = panel.requests.length;

  panel.fire("indbody", "change", { id: "reqkind", value: "freight" });
  let table = panel.html("reqtable");
  assert.ok(table.includes("Veldspar"));
  assert.ok(!table.includes("Heavy Water") && !table.includes("Rifter"));

  panel.fire("indbody", "change", { id: "reqkind", value: "all" });
  panel.fire("indbody", "change", { id: "reqassign", value: "unassigned" });
  table = panel.html("reqtable");
  assert.ok(table.includes("Light Missile Launcher"));
  assert.ok(table.includes("White Glaze"));
  assert.ok(!table.includes("Heavy Water"), "a market order is not an unassigned one");
  assert.ok(!table.includes("Veldspar"), "and a hauled one is not unassigned");

  panel.fire("indbody", "change", { id: "reqassign", value: "design" });
  table = panel.html("reqtable");
  assert.ok(table.includes("Heavy Water"));
  assert.ok(!table.includes("Light Missile Launcher"));

  panel.fire("indbody", "change", { id: "reqassign", value: "all" });
  panel.fire("indbody", "input", { id: "reqq", value: "dale mercer" });
  table = panel.html("reqtable");
  assert.ok(table.includes("Pyerite"), "the filter reaches the pilots named in an assignment");
  assert.ok(!table.includes("Veldspar"));
  panel.fire("indbody", "input", { id: "reqq", value: "nothing like this" });
  assert.ok(panel.html("reqtable").includes("No request matches that."));
  assert.equal(panel.requests.length, before, "filtering asks the server nothing");
});

test("a bridge without the request list says so, and a snapshot read explains what it lacks", async () => {
  const older = await bootPanel({ industry: factionIndustryPayload });
  await older.probe.pollEconomy();
  older.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  assert.ok(older.html("indview").includes("predates the request list"));
  assert.ok(!older.html("indsubnav").includes("Requests<span"), "no count is claimed on the tab");

  const snapshot = await bootPanel({
    industry: (options) => {
      const payload = requestsPayload(options);
      payload.source = "snapshot";
      payload.snapshot = { updatedAtMs: 1, ageMs: 1_000, stale: false, status: "complete",
        complete: true, generation: 1 };
      payload.liveReason = "no handshake file";
      return payload;
    },
  });
  await snapshot.probe.pollEconomy();
  snapshot.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  assert.ok(snapshot.html("reqnotes").includes("stock-class station inputs need the running server"));
});

test("Shortfalls shows current pilots, named missing items and blockers separately from rearm and history", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    if (payload.detail) payload.detail.replacementNeeds = { state: "available", waitingDestroyed: 69, survivorRearm: 87,
      firstIssue: 321, history: 8, rearmRows: [], firstIssueRows: [], historyRows: [],
      destroyedRows: [{ actorID: "waiting", pilotName: "Waiting pilot", corporationID: 1, corporationName: "Amarr Patrol Corps",
        shipTypeID: 602, shipName: "Kestrel", stage: "pending", createdAtMs: 1_699_999_000_000,
        blockers: ["NO_ELIGIBLE_PRODUCER"], requirements: [{ typeID: 201, typeName: "Scourge Light Missile",
          quantity: 329, missingQuantity: 329, blockingReason: "NO_ELIGIBLE_PRODUCER", inputRequirements: [] }] }] };
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "short" } } });
  const html = panel.html("indview");
  for (const label of ["Destroyed ships waiting", "Survivors needing rearm", "First issues waiting", "69 pilots", "87 pilots",
    "321 pilots", "1 shown", "Waiting pilot", "Kestrel", "Amarr Patrol Corps", "Scourge Light Missile", "329", "no station can build it", "Demand history"]) assert.ok(html.includes(label), label);
  assert.ok(!html.includes("329 pilots"));
  assert.ok(!html.includes("undefined"));
});

test("#321: Shortfalls counts down recovery and ship-fetch waits from the saved clocks, and history shows boarding", async () => {
  const nowMs = 1_700_000_000_000, home = "H-PA29 V - Moon 1 - Guristas Assembly Plant";
  const pilot = (actorID, extra) => ({ actorID, pilotName: actorID, corporationID: 1, corporationName: "Guristas",
    shipTypeID: 621, shipName: "Caracal", stage: "credited", createdAtMs: nowMs - 170_000, stationName: home,
    requirements: [{ typeID: 621, typeName: "Caracal", quantity: 1, missingQuantity: 0, supplyStatus: "available_local" }],
    blockers: ["AWAITING_PILOT_ISSUE"], recovery: null, shipFetch: null, ...extra });
  const short = [{ typeID: 201, typeName: "Scourge Light Missile", quantity: 329, missingQuantity: 329,
    blockingReason: "NO_ELIGIBLE_PRODUCER", inputRequirements: [] }];
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    if (payload.detail) payload.detail.replacementNeeds = { state: "available", waitingDestroyed: 5, survivorRearm: 0,
      firstIssue: 0, history: 1, rearmRows: [], firstIssueRows: [],
      historyRows: [{ demandID: "LER-00000001", shipTypeID: 621, shipName: "Caracal", corporationName: "Guristas",
        replacementKind: "destroyed", stage: "issued", createdAtMs: nowMs - 600_000, pilotIssuedAtMs: nowMs - 300_000 },
        { demandID: "LER-00000000", shipTypeID: 621, shipName: "Caracal", corporationName: "Guristas", replacementKind: "destroyed",
          stage: "issued", createdAtMs: nowMs - 9_000_000, pilotIssued: true, pilotIssuedAtMs: 0 }],
      destroyedRows: [
        pilot("ready", { recovery: { phase: "home", lostAtMs: nowMs - 170_000, readyAtMs: nowMs + 130_000, blocker: null } }),
        pilot("short", { stage: "pending", requirements: short, blockers: ["NO_ELIGIBLE_PRODUCER"],
          recovery: { phase: "home", lostAtMs: nowMs - 60_000, readyAtMs: nowMs + 240_000, blocker: null } }),
        pilot("boarding", { stage: "pending", requirements: short, blockers: ["NO_ELIGIBLE_PRODUCER"],
          recovery: { phase: "boarding", lostAtMs: nowMs - 900_000, readyAtMs: nowMs - 600_000, blocker: "CAPSULEER_WAITING_FOR_FINITE_FIT" },
          shipFetch: { inProgress: false, phase: null, waitingSinceMs: nowMs - 600_000, eligibleAtMs: nowMs + 2_100_000, blocked: null } }),
        pilot("stranded", { stage: "pending", requirements: short, blockers: ["NO_ELIGIBLE_PRODUCER"],
          shipFetch: { inProgress: false, phase: null, waitingSinceMs: nowMs - 3_000_000, eligibleAtMs: nowMs - 300_000,
            blocked: "NO_SURPLUS_FIT_IN_FACTION" } }),
        pilot("legacy", {})] };
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "short" } } });
  const html = panel.html("indview");
  for (const text of ["Recovering at " + home + " — ship ready; boards in 2m 10s",
    "Recovering at " + home + " — recovery ends in 4m 00s; still needs no station can build it",
    "no station can build it; may fetch a ship from another station in 35m 00s",
    "may fetch a ship from another station now — no spare fit elsewhere in the faction",
    "Ready locally; awaiting pilot issue", "<th>Boarded</th>", "5m 00s ago", "5m 00s after the loss", "boarded; time not kept"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes("waiting for a complete fit"), "the boarding retry code is not repeated as a second reason");
  assert.ok(!html.includes("undefined"));
});

test("a credited pilot whose spare was taken waits for a complete fit, not 'ship ready'", async () => {
  const nowMs = 1_700_000_000_000, home = "H-PA29 V - Moon 1 - Guristas Assembly Plant";
  const pilot = (actorID, recovery) => ({ actorID, pilotName: actorID, corporationID: 1, corporationName: "Guristas",
    shipTypeID: 11993, shipName: "Cerberus", stage: "credited", createdAtMs: nowMs - 900_000, stationName: home,
    requirements: [{ typeID: 11993, typeName: "Cerberus", quantity: 1, missingQuantity: 0, supplyStatus: "available_local" }],
    blockers: ["AWAITING_PILOT_ISSUE"], recovery, shipFetch: null });
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    if (payload.detail) payload.detail.replacementNeeds = { state: "available", waitingDestroyed: 2, survivorRearm: 0,
      firstIssue: 0, history: 0, rearmRows: [], firstIssueRows: [], historyRows: [],
      destroyedRows: [
        pilot("grounded", { phase: "boarding", lostAtMs: nowMs - 900_000, readyAtMs: nowMs - 600_000,
          blocker: "CAPSULEER_WAITING_FOR_FINITE_FIT" }),
        pilot("recovered", { phase: "home", lostAtMs: nowMs - 900_000, readyAtMs: nowMs - 600_000,
          blocker: "CAPSULEER_WAITING_FOR_FINITE_FIT" })] };
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "short" } } });
  const html = panel.html("indview");
  for (const text of ["Waiting for a complete fit at " + home, "Recovered at " + home + "; still needs a complete fit",
    'title="credited">sent to shared spares (not held for this pilot)']) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("ship ready") && !html.includes("boarding now"));
});

test("Shortfalls says a survivor rearms when its flight docks, and for how long it has been out", async () => {
  const nowMs = 1_700_000_000_000, home = "H-PA29 V - Moon 1 - Guristas Assembly Plant";
  const survivor = (actorID, rearmWait) => ({ actorID, pilotName: actorID, corporationID: 1, corporationName: "Guristas",
    replacementKind: "rearm", shipTypeID: 621, shipName: "Caracal", stage: "unrequested", createdAtMs: 0, stationName: home,
    requirements: [{ typeID: 209, typeName: "Scourge Heavy Missile", quantity: 15, missingQuantity: 0, supplyStatus: "available_local" }],
    blockers: [], recovery: null, shipFetch: null, rearmWait });
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    if (payload.detail) payload.detail.replacementNeeds = { state: "available", waitingDestroyed: 0, survivorRearm: 3,
      firstIssue: 0, history: 0, destroyedRows: [], firstIssueRows: [], historyRows: [],
      rearmRows: [
        survivor("patrol", { flightID: "f1", phase: "mission_holding", docked: false, outSinceMs: nowMs - 175_500_000 }),
        survivor("docked", { flightID: "f2", phase: "docked", docked: true, outSinceMs: 0 }),
        survivor("unknown", null)] };
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "short" } } });
  const html = panel.html("indview");
  for (const text of ["Stock ready at " + home + "; rearms when its flight next docks (in space 48h 45m)",
    "Docked; rearming from stock at " + home, "Stock ready at " + home + "; rearms when its flight next docks<",
    "No request raised yet"]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("awaiting pilot issue"), "a survivor is not waiting for a pilot issue");
  assert.ok(!html.includes("age unavailable"));
  assert.ok(!html.includes("undefined"));
});

test("offline Shortfalls reports unavailable current needs even with recorded history", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = industryPayload(options);
    payload.source = "snapshot";
    if (payload.detail) payload.detail.replacementNeeds = { state: "unavailable", reason: "offline snapshot", waitingDestroyed: null,
      survivorRearm: null, firstIssue: null, history: 0, historyRows: [] };
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "short" } } });
  const html = panel.html("indview");
  assert.ok(html.includes("Current pilot replacement needs are unavailable"));
  assert.ok(!html.includes("No pilots waiting"));
});

// Owner, 3 Nov 2026: the Guristas fly Gila, Mamba and Rattlesnake, but the
// Blueprints list showed only what a factory had touched, so their library
// looked missing. The list now opens on every original the faction owns, and
// the factories' own working list is one dropdown away.
function ownedBlueprintPayload(options) {
  const payload = factionIndustryPayload(options);
  if (payload.detail) {
    const row = (itemID, name, product, extra = {}) => ({
      sourceID: "item:" + itemID, blueprintItemID: itemID, blueprintTypeID: itemID - 8000,
      blueprintName: name + " Blueprint", productTypeID: product, productTypeName: name,
      corporationID: 1000127, stationID: 60012556,
      stationName: "6NJ8-V VII - Moon 2 - Guristas Logistic Support",
      materialEfficiency: 6, timeEfficiency: 10, original: true,
      inUse: false, activity: null, copiesOut: 0, ...extra,
    });
    payload.detail.ownedBlueprints = [
      row(9001, "Caracal", 621, { inUse: true, activity: "copying", copiesOut: 2,
        stationID: 60000001, materialEfficiency: 8, timeEfficiency: 16 }),
      row(9010, "Gila", 17715, { buildsFromResearchCopies: require("../../server/src/space/npc/ambientTraffic/livingEconomyCatalog")
        .getGood(17715).factionRecipe.kind === "advanced", copiesOut: 1 }),
      row(9011, "Mamba", 33151),
    ];
    payload.detail.ownedBlueprintCount = 3;
    payload.detail.ownedBlueprintsInUse = 1;
    payload.detail.ownedBlueprintDesigns = 3;
    payload.detail.ownedBlueprintHolders = 1;
    payload.detail.ownedBlueprintsFromResearchCopies = payload.detail.ownedBlueprints.filter(row => row.buildsFromResearchCopies).length;
    payload.detail.ownedBlueprintState = "available";
  }
  return payload;
}

test("Blueprints opens on every original the faction owns, used or not", async () => {
  const panel = await bootPanel({ industry: ownedBlueprintPayload });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  panel.fire("indbody", "click", { 'button[data-factab]': { dataset: { factab: "blueprints" } } });
  const before = panel.requests.length;
  const tabs = plain(panel.html("factabs"));
  assert.ok(tabs.includes("3 owned &middot; 1 in use"), tabs);
  assert.ok(!tabs.includes("designs"), "one holder: no design count");
  assert.ok(tabs.includes("1 in use by factories, 2 not used yet"), tabs);
  assert.ok(!tabs.includes("built from research copies"), tabs);
  assert.ok(panel.html("facbar").includes('id="facowned"'), "the owned / in use choice is offered");
  let list = panel.html("factable");
  assert.ok(list.includes("Gila Blueprint"), "an untouched original is listed");
  assert.ok(list.includes("Mamba Blueprint"));
  assert.ok(list.includes("Mamba Blueprint <span class=\"sub\">owned original &middot; not used yet</span>"));
  assert.ok(list.includes("Gila Blueprint <span class=\"sub\">owned original &middot; not used yet &middot; 1 copy out"),
    "the permanent pirate original has no research-copy label; its old copy remains visible");
  assert.ok(!list.includes("factories build this hull from research copies"));
  assert.ok(!list.includes("held by"), "one holder: no holder on the row");
  assert.ok(list.includes("owned original &middot; in use by factories &middot; 2 copies out"));
  assert.ok(list.includes('class="a now" title="Copying"'), "the one being copied lights Copying");
  assert.ok(list.includes("Guristas Logistic Support"), "a station outside the faction list is named");
  assert.ok(list.includes("Malkalen V - Moon 3"), "a faction station uses its own name");
  assert.ok(!list.includes("Warrior II Blueprint"), "the working list is not mixed in");
  assert.ok(!list.includes('class="eff assumed"'), "a real owned original is never dimmed");
  panel.fire("indbody", "input", { id: "facq", value: "gila" });
  list = panel.html("factable");
  assert.ok(list.includes("Gila Blueprint") && !list.includes("Mamba Blueprint"), "the filter finds the Gila");
  panel.fire("indbody", "input", { id: "facq", value: "" });
  panel.fire("indbody", "change", { id: "facowned", value: "inuse" });
  list = panel.html("factable");
  assert.ok(list.includes("Warrior II Blueprint"), "in use by factories is today's working list");
  assert.ok(!list.includes("Gila Blueprint"));
  assert.ok(panel.html("facbar").includes('id="fackind"'), "originals-or-copies is back for the working list");
  assert.ok(plain(panel.html("factabs")).includes("2 originals, 2 copies out"));
  assert.ok(!list.includes("undefined") && !list.includes("NaN"));
  assert.equal(panel.requests.length, before, "switching costs no request");
  panel.fire("indbody", "change", { id: "facowned", value: "owned" });
});

test("an advanced original still explains its research copies", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = ownedBlueprintPayload(options);
    if (payload.detail) {
      Object.assign(payload.detail.ownedBlueprints[1], { productTypeName: "Taranis",
        productTypeID: 11200, blueprintName: "Taranis Blueprint", buildsFromResearchCopies: true });
      payload.detail.ownedBlueprintsFromResearchCopies = 1;
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  panel.fire("indbody", "click", { 'button[data-factab]': { dataset: { factab: "blueprints" } } });
  assert.ok(plain(panel.html("factabs")).includes("1 in use by factories, 1 not used yet, 1 built from research copies"));
  assert.ok(panel.html("factable").includes("Taranis Blueprint"));
  assert.ok(panel.html("factable").includes("factories build this hull from research copies &middot; 1 research copy out"));
});

test("a bridge without the owned list keeps the working list as before", async () => {
  const panel = await factoryPanel("blueprints");
  assert.ok(!panel.html("facbar").includes('id="facowned"'));
  assert.ok(plain(panel.html("factabs")).includes("4 in use"));
  assert.ok(panel.html("factable").includes("Warrior II Blueprint"));
});

test("an empire's two custodians: design count on the badge, holder on the row", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    if (payload.detail) {
      const row = (itemID, corporationID, corporationName, extra = {}) => ({
        sourceID: "item:" + itemID, blueprintItemID: itemID, blueprintTypeID: 949,
        blueprintName: "Kestrel Blueprint", productTypeID: 602, productTypeName: "Kestrel",
        corporationID, corporationName, stationID: 60000001, stationName: "",
        materialEfficiency: 6, timeEfficiency: 10, original: true,
        inUse: false, activity: null, copiesOut: 0, ...extra,
      });
      payload.detail.ownedBlueprints = [
        row(9101, 1000005, "Hyasyoda Corporation", { inUse: true }),
        row(9102, 1000015, "Caldari Steel"),
      ];
      Object.assign(payload.detail, { ownedBlueprintCount: 2, ownedBlueprintDesigns: 1,
        ownedBlueprintHolders: 2, ownedBlueprintsInUse: 1, ownedBlueprintsFromResearchCopies: 0,
        ownedBlueprintState: "available" });
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  panel.fire("indbody", "click", { 'button[data-factab]': { dataset: { factab: "blueprints" } } });
  panel.fire("indbody", "change", { id: "facowned", value: "owned" });
  assert.ok(plain(panel.html("factabs")).includes("2 owned (1 design) &middot; 1 in use"));
  const list = panel.html("factable");
  assert.ok(list.includes("in use by factories &middot; held by Hyasyoda Corporation"));
  assert.ok(list.includes("not used yet &middot; held by Caldari Steel"), "the spare reads as the second holder's");
});

// LU Industry ADDENDUM 3: an original the faction recipe builds without says
// so, rather than "not used yet" forever; the tab counts each kind.
test("owned originals built from the faction recipe say the original is not needed", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = factionIndustryPayload(options);
    if (payload.detail) {
      const row = (itemID, name, extra = {}) => ({
        sourceID: "item:" + itemID, blueprintItemID: itemID, blueprintTypeID: itemID,
        blueprintName: name + " Blueprint", productTypeID: 0, productTypeName: name,
        corporationID: 1000127, corporationName: "Guristas", stationID: 60000001, stationName: "",
        materialEfficiency: 6, timeEfficiency: 10, original: true, inUse: false, activity: null,
        copiesOut: 0, buildsFromResearchCopies: false, buildsFromFactionRecipe: false, ...extra,
      });
      payload.detail.ownedBlueprints = [
        row(9401, "Gila", { buildsFromFactionRecipe: true }),
        row(9402, "Caracal", { buildsFromFactionRecipe: true, inUse: true, activity: "research_material" }),
        row(9403, "Taranis", { buildsFromResearchCopies: true }),
        row(9404, "Tayra"),
      ];
      Object.assign(payload.detail, { ownedBlueprintCount: 4, ownedBlueprintDesigns: 4,
        ownedBlueprintHolders: 1, ownedBlueprintsInUse: 1, ownedBlueprintsFromResearchCopies: 1,
        ownedBlueprintsFromFactionRecipe: 1, ownedBlueprintState: "available" });
    }
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "factory" } } });
  panel.fire("indbody", "click", { 'button[data-factab]': { dataset: { factab: "blueprints" } } });
  panel.fire("indbody", "change", { id: "facowned", value: "owned" });
  assert.ok(plain(panel.html("factabs")).includes(
    "1 in use by factories, 1 not used yet, 1 built from faction recipes, 1 built from research copies"));
  const list = panel.html("factable");
  assert.ok(list.includes("Gila Blueprint <span class=\"sub\">owned original &middot; factories build this from the faction recipe (original not needed)</span>"));
  assert.ok(list.includes("Caracal Blueprint <span class=\"sub\">owned original &middot; in use by factories</span>"), "in use wins");
  assert.ok(list.includes("Taranis Blueprint <span class=\"sub\">owned original &middot; factories build this hull from research copies</span>"));
  assert.ok(list.includes("Tayra Blueprint <span class=\"sub\">owned original &middot; not used yet</span>"));
});

test("#330: a finished mining order stays listed under the open ones with what it delivered", async () => {
  const panel = await bootPanel({ industry: options => {
    const payload = requestsPayload(options);
    const serverNow = payload.serverTime || Date.now();
    if (payload.detail?.requests) payload.detail.requests.finished = [requestRow({
      requestID: "mining:98190101:46280", kind: "mining", requestClass: "ore", typeID: 46280, typeName: "Brimful Zeolites",
      requestedQuantity: 100, deliveredQuantity: 884, remainingQuantity: 0, status: "finished",
      corporationName: "Caldari Mining Company", finishedAtMs: serverNow - 2 * 3_600_000,
      assignment: { state: "finished", reason: null, count: 1, items: [{ kind: "mining_mission", missionID: "MM-9",
        phase: "complete", deliveredUnits: 884, carrying: false }] },
    })];
    return payload;
  } });
  await panel.probe.pollEconomy();
  panel.fire("indbody", "click", { 'button[data-indview]': { dataset: { indview: "requests" } } });
  const table = plain(panel.html("reqtable"));
  assert.ok(table.includes("Finished in the last 24 h"), table);
  assert.ok(table.includes("Brimful Zeolites"), "the finished order is listed");
  assert.match(table, /delivered 884 of 100/);
  assert.ok(table.indexOf("Finished in the last 24 h") > table.indexOf("Heavy Water"), "after the open requests");
  panel.fire("indbody", "input", { id: "reqq", value: "heavy water" });
  assert.equal(plain(panel.html("reqtable")).includes("Brimful Zeolites"), false, "the filter applies to finished rows too");
});
