"use strict";
/**
 * The Server workspace, mounted as the browser runs it.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelServer.test.js
 *
 * Server was the Universe tab. It gained population trends kept by the page (a
 * ring of the last 120 reads), and its road network shrank to counts and a few
 * named routes, because the routes themselves are drawn on the Atlas.
 *
 * This is the workspace that MERGES: live counts come off the bridge, the rest
 * comes off a game store snapshot up to 25 seconds old, and every band carries a
 * pill saying which of the two it is. A merge that silently prefers the wrong
 * half is invisible -- the numbers are all plausible, and nothing on the page
 * looks broken -- which is why the cases below are mostly about the pill rather
 * than about the counts under it.
 *
 * Two of them are worth stating outright, because they read like bugs and are
 * not:
 *
 *   1. "What the cluster is doing" is DELIBERATELY the snapshot's answer even
 *      when the counts above it are live. getStatus() reports roles and phases;
 *      the activity vocabulary only exists on the stored row.
 *   2. The health band is live-only and hides itself rather than drawing a
 *      snapshot's stale answer as though the server had just said it.
 *
 * The settings half writes, so it gets the same treatment My crews and the
 * Sandbox get: what is posted, and what happens when the server refuses.
 */

const test = require("node:test");
const assert = require("node:assert");

const { clickMention, createFakeDocument, mountModules } = require("./panelDom.js");

const NOW_MS = 1_700_000_000_000;

function universePayload(overrides = {}) {
  return {
    nowMs: NOW_MS,
    source: "live",
    snapshotAvailable: true,
    statusAgeMs: 1_200,
    liveReason: null,
    snapshot: { ageMs: 8_000, generation: 41, status: "complete", complete: true, stale: false },
    activityBreakdownIsSnapshot: true,
    population: {
      pilots: 1_200,
      target: 1_200,
      flights: 388,
      materializedShips: 14,
      systemsWithTraffic: 96,
      hostilePilots: 7,
      presence: { virtual: 1_100, inSpace: 62, docked: 38, unassigned: 5 },
      allocation: {
        allocationPolicyRevision: 2,
        complete: true,
        roleCoverage: { required: 108, filled: 108 },
        roleCells: [{
          factionID: 500001, factionName: "Amarr Empire", role: "hauler",
          corporationName: "Caldari Hauling", corporationID: 1000002,
          operatingFamily: "hauler", targetActors: 20, actualActors: 20,
          shortfall: 0, fallbackActors: 2, fallbackReasons: { "same-faction fallback": 2 },
          policyReason: "same-faction role specialist", filled: true,
        }],
        findings: [], findingsTotal: 0,
        migration: {
          pendingFlights: 1, grandfatheredBusyFlights: 1,
          pendingRetirementCount: 1,
          pendingRetirementFlights: [{ flightID: "living_flight_0042", blockers: ["cargo reservation"] }],
          pendingStockReturns: 0,
        },
      },
      manufacturerCapacity: {
        required: 9, filled: 9, complete: true,
        allocatedManufacturerIdentities: 90,
        intrinsicallyCapableManufacturers: 90,
        intrinsicManufacturingCapableManufacturers: 90,
        intrinsicResearchCapableManufacturers: 90,
        manufacturersWithUsableIndustryWork: 34,
        workOperationalManufacturers: 0,
        workStatus: "unknown",
        countingRule: "unique authoritative Manufacturer identity; intrinsic capacity is separate from facility-backed work",
        cells: [{
          factionID: 500001, targetPilots: 10, pilots: 10,
          allocatedManufacturerIdentities: 10, intrinsicallyCapable: 10,
          intrinsicManufacturingCapable: 10, researchCapable: 10,
          usableIndustryWork: 0, workOperational: 0,
          productionSlots: 65, workStatus: "unavailable",
          workAvailabilityBlockers: { "NO_REAL_PRODUCTION_STATION_OR_WORK_PATH": 10 },
        }],
      },
      activities: [
        { key: "hauling", label: "Hauling", pilots: 140 },
        { key: "gate_camp", label: "Gate camp", pilots: 12 },
      ],
    },
    encounters: { total: 6, active: 2 },
    conflict: { roamingEnabled: true, activeCamps: 2, campLimit: 6, roamingGroups: 18 },
    economy: {
      running: true, activeJobs: 72, stations: 240, industryJobs: 31,
      stockRows: 18_400, pendingMiningDeposits: 3,
    },
    modules: { available: true, enabledCount: 4, moduleCount: 5 },
    replacement: { holds: 0 },
    ...overrides,
  };
}

function settingsPayload(overrides = {}) {
  return {
    online: true,
    revision: 7,
    settings: [
      {
        id: "livingUniversePopulationSize",
        label: "Population size",
        kind: "number",
        value: 1_000,
        options: [1_000, 2_000, 3_000],
        shadowed: false,
        source: "config",
      },
      {
        id: "livingConflictRoamingEnabled",
        label: "Roaming",
        kind: "boolean",
        value: true,
        shadowed: false,
        source: "config",
      },
    ],
    ...overrides,
  };
}

const TRAFFIC = {
  available: true, systemsWithTraffic: 96,
  busiest: [
    { system: { id: 30000142, name: "Jita", security: 0.9 }, flights: 48, pirateFlights: 0 },
    { system: { id: 30002659, name: "Perold", security: 0.3 }, flights: 12, pirateFlights: 3 },
  ],
};

const ROUTES = {
  available: true,
  topology: { routes: 412, networkRoutes: 380, dutyRoutes: 32, systems: 1904, gateLegs: 2231 },
  traffic: [
    { routeID: "trade:jita-amarr", routeClass: "trade", riskBand: "highsec", jumps: 9, flights: 20, pilots: 48,
      materialized: 2, fromSystemID: 30000142, fromSystemName: "Jita", toSystemID: 30002187,
      toSystemName: "Amarr", endpointsDiffer: true },
    { routeID: "quiet", routeClass: "trade", riskBand: "highsec", jumps: 3, flights: 0, pilots: 0,
      materialized: 0, fromSystemID: 1, fromSystemName: "A", toSystemID: 2, toSystemName: "B", endpointsDiffer: true },
  ],
  routesTotal: 412,
  destinations: [{ systemID: 30000142, systemName: "Jita", security: 0.9, pilots: 212, flights: 60, arrived: 40 }],
  destinationsTotal: 130,
  pilotsOnRoutes: 900,
  flightsOnRoutes: 300,
  unrouted: { pilots: 17, flights: 6 },
};

async function bootPanel({ view = universePayload(), settings = settingsPayload(), answer = null, nowMs = NOW_MS } = {}) {
  let current = view;
  const { document, nodes, listeners } = createFakeDocument();
  const posts = [];
  const context = {
    console, Date: class extends Date { static now() { return nowMs; } }, Math, JSON, URL, URLSearchParams,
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
    async fetch(url, init) {
      const route = String(url).split("?", 1)[0];
      if (init && init.method === "POST") {
        posts.push({ route, body: JSON.parse(init.body) });
        return { ok: true, status: 200, async json() { return answer || { online: true, applied: [], refused: [] }; } };
      }
      const body = route === "api/universe"
        ? current
        : route === "api/traffic"
          ? TRAFFIC
        : route === "api/universe/settings"
          ? settings
          : route === "api/hiring"
            ? { online: true, pilots: [], packages: [] }
            : { available: false, nowMs: NOW_MS, dbPath: "-", namesLoaded: true, contracts: [], message: "-" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);

  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  await settle();
  // The workspace only polls when it is the open one, which is what the browser
  // does too -- nothing reads the universe while the crew cards are up.
  app.shell.selectTab("server");
  await settle();
  await settle();

  return {
    app,
    posts,
    settle,
    listeners,
    document,
    nodes,
    setView(next) { current = next; },
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    hidden: (id) => Boolean(nodes.get(id) && nodes.get(id).hidden),
    input(matches, selector = "input[data-setting]", container = "unisettings") {
      for (const handler of listeners.get(container + ":input") || []) {
        handler({ target: { value: matches.value, dataset: matches.dataset, closest: (s) => (s === selector ? matches : null) } });
      }
      return settle();
    },
    change(matches, selector = "select[data-setting]", container = "unisettings") {
      for (const handler of listeners.get(container + ":change") || []) {
        handler({ target: { value: matches.value, dataset: matches.dataset, closest: (s) => (s === selector ? matches : null) } });
      }
      return settle();
    },
    click(id, matches) {
      for (const handler of listeners.get(id + ":click") || []) {
        handler({ target: { closest: (selector) => matches[selector] || null } });
      }
      return settle();
    },
  };
}

test("a role cell's corporation opens in the inspector", async () => {
  const panel = await bootPanel();
  assert.equal(clickMention(panel.listeners, panel.html("uniallocation"), "corp"), "corp:1000002");
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.equal(panel.app.inspector.inspectorCurrent().id, "1000002");
});

test("a live read says so, and dates the snapshot underneath it anyway", async () => {
  const panel = await bootPanel();
  const bar = panel.html("unibar");

  assert.ok(bar.includes("live from the server"), "the page says which half answered");
  assert.ok(bar.includes("generation 41"), "and which snapshot is sitting behind it");
  assert.ok(bar.includes("live counts"), "with the age of the live half as well");
  assert.ok(bar.includes("data 1 s old"), "worded as the data age (1,200 ms -> 1 s)");
  assert.ok(!bar.includes("the server is not answering"), "nothing claims the bridge is down");
});

test("a snapshot-only read names the reason the live half is missing", async () => {
  const panel = await bootPanel({
    view: universePayload({ source: "snapshot", statusAgeMs: null, liveReason: "the bridge is not installed" }),
  });
  const bar = panel.html("unibar");

  assert.ok(bar.includes("game store snapshot"), "the pill flips");
  assert.ok(bar.includes("the bridge is not installed"), "and says why, in the server's words");
  assert.ok(!bar.includes("live counts"), "a snapshot has no live age to report");
});

test("the bar shows the cached data age in whole seconds (#393)", async () => {
  const panel = await bootPanel({ view: universePayload({ statusAgeMs: 27_900 }) });
  assert.ok(panel.html("unibar").includes("data 27 s old"));
  const zero = await bootPanel({ view: universePayload({ statusAgeMs: 0 }) });
  assert.ok(zero.html("unibar").includes("data 0 s old"), "a fresh walk reads 0 s, not nothing");
});

test("the population band is labelled with the source it actually came from", async () => {
  const live = await bootPanel();
  assert.ok(/class="src live">live</.test(live.html("unitotals")), "live counts say live");

  const snap = await bootPanel({ view: universePayload({ source: "snapshot", statusAgeMs: null }) });
  assert.ok(/class="src snap">snapshot</.test(snap.html("unitotals")), "and a snapshot says snapshot");
});

test("allocation reports faction-role targets, fallback reasons, worker capacity and pending migration", async () => {
  const panel = await bootPanel();
  const allocation = panel.html("uniallocation");

  assert.ok(allocation.includes("Faction role allocation"));
  assert.ok(allocation.includes("Amarr Empire") && allocation.includes("hauler"));
  assert.ok(allocation.includes("20"), "the role target and actual counts are present");
  assert.ok(allocation.includes("same-faction fallback"), "fallback reason is visible");
  assert.ok(allocation.includes("Manufacturer capability and work availability"));
  assert.ok(allocation.includes("Usable industry work"));
  assert.ok(allocation.includes("65"), "production slots are visible");
  assert.ok(allocation.includes("living_flight_0042") && allocation.includes("cargo reservation"));
});

test("the census presentation keeps target, actual, work status and migration distinct", async () => {
  const base = universePayload();
  const factionNames = [
    "Caldari State", "Minmatar Republic", "Amarr Empire", "Gallente Federation",
    "Guristas Pirates", "Angel Cartel", "Blood Raider Covenant", "Sansha's Nation",
    "Serpentis",
  ];
  const factionTargets = Object.fromEntries(factionNames.map((factionName, index) => [
    String(500001 + index), {
      factionID: 500001 + index,
      factionName,
      total: 100,
      roles: { manufacturer: 10 },
    },
  ]));
  const actualFactions = Object.fromEntries(Object.values(factionTargets).map(faction => [
    String(faction.factionID), {
      factionID: faction.factionID,
      factionName: faction.factionName,
      total: faction.factionID === 500001 ? 37 : 0,
      roles: { manufacturer: faction.factionID === 500001 ? 4 : 0 },
    },
  ]));
  const census = {
    configuredPopulationTarget: 900,
    actualUniquePeople: 37,
    target: {
      factions: factionTargets,
      blocks: { manufacturer: 90, combat: 300 },
      roles: { manufacturer: 90 },
      corporations: {
        "1000001": { corporationID: 1000001, corporationName: "Caldari Industrial Company", targetPeople: 90 },
      },
    },
    actual: {
      actorRows: 39,
      factions: actualFactions,
      blocks: { manufacturer: 4, combat: 33 },
      corporations: { "1000001": { corporationID: 1000001, corporationName: "Caldari Industrial Company", total: 4 } },
      presence: { inSpace: 20, physical: 5, virtual: 15, docked: 17, unassigned: 0 },
    },
    roleCells: [{
      factionID: 500001, factionName: "Caldari State", role: "manufacturer",
      corporationID: 1000001, corporationName: "Caldari Industrial Company",
      operatingFamily: "hauler", targetActors: 10, actualActors: 4, actualPeople: 4,
      shortfall: 6, fallbackActors: 0, fallbackReasons: {}, filled: false,
      allocated: true, legallyBased: true, operational: false,
      allocatedActors: 4, legallyBasedActors: 4, capableActors: 2,
      usableActors: 0, operationalActors: 0, activeActors: 0,
      idleReadyActors: 0, workBlockedActors: 0, unknownActors: 4,
      operationalStatus: "unknown",
      operationalReason: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244",
      blocked: true, migrationPending: true,
    }, {
      // Planned at zero (#294 moved shuttles to hauling): not a missing-work cell.
      factionID: 500001, factionName: "Caldari State", role: "shuttle",
      corporationID: 1000001, corporationName: "Caldari Industrial Company",
      operatingFamily: "shuttle", targetActors: 0, actualActors: 0, actualPeople: 0,
      shortfall: 0, fallbackActors: 0, fallbackReasons: {}, filled: false,
      allocated: false, legallyBased: false, operational: false,
      operationalStatus: "unknown", operationalReason: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244",
    }],
    manufacturer: {
      total: 37, allocatedManufacturerIdentities: 37,
      intrinsicallyCapable: 4, intrinsicManufacturingCapable: 4,
      intrinsicResearchCapable: 4, manufacturersWithUsableIndustryWork: 0,
      productionCapable: 4,
      byFaction: { "500001": {
        factionID: 500001, factionName: "Caldari State", targetPeople: 10,
        people: 4, allocatedManufacturerIdentities: 4,
        intrinsicallyCapable: 2, intrinsicManufacturingCapable: 2,
        researchCapable: 2, usableIndustryWork: 0, productionCapable: 2,
        productionSlots: 7,
        blockers: { "NO_PRODUCTION_QUEUE": 2 },
        workAvailabilityBlockers: { "NO_PRODUCTION_QUEUE": 2 },
      } },
      duplicateIndustryRows: 3,
    },
    formations: { complete: { total: 12 }, malformedCount: 1 },
    migration: {
      status: "pending", pending: true, pendingFlights: [{ flightID: "flight-1" }],
      pendingFlightKeys: [{ flightID: "flight-1" }], pendingRetirementCount: 1,
      pendingRetirementFlights: [{ flightID: "flight-2", stage: "retirement_pending_busy", blockers: ["flight-has-reservations-or-work"] }],
      pendingStockReturns: 1, pendingManufacturerRows: [],
      blockerReasons: [{ reason: "EQUIPMENT_HANDOFF_PENDING_STOCK_RETURN", count: 1 }],
    },
    status: {
      operational: { status: "unknown", reason: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" },
      blocked: { value: true, cells: 1 },
    },
  };
  const allocation = {
    ...base.population.allocation,
    target: 900,
    complete: false,
    roleCoverage: { required: 1, filled: 0, legal: 1 },
    legalRoleCoverage: { required: 1, filled: 1 },
    roleCells: census.roleCells,
    targetBlocks: census.target.blocks,
    targetRoles: census.target.roles,
    factionTargets: census.target.factions,
    actual: census.actual,
    census,
    manufacturer: census.manufacturer,
    formations: census.formations,
    migration: census.migration,
    censusMigration: census.migration,
    findings: [{ factionName: "Caldari State", role: "manufacturer", reason: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" }],
    findingsTotal: 1,
  };
  const panel = await bootPanel({
    view: universePayload({
      population: {
        ...base.population,
        target: 900,
        pilots: 37,
        actualUniquePeople: 37,
        actorRows: 39,
        manufacturerCapacity: null,
        allocation,
      },
    }),
  });

  assert.ok(panel.html("unitotals").includes("Unique people"));
  assert.ok(panel.html("unitotals").includes("39 actor rows joined"));
  const html = panel.html("uniallocation");
  for (const factionName of factionNames) assert.ok(html.includes(factionName), factionName);
  assert.ok(html.includes("Work status") && html.includes("ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244"));
  assert.ok(html.includes("work status unknown: work not confirmed yet"), "the catch-all code reads in plain words");
  assert.ok(html.includes("not planned for this faction"), "a role planned at zero is not reported as missing work");
  assert.ok(html.includes('title="ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244"'), "the code stays on hover");
  assert.ok(!html.includes("(#244)"), "#244 is closed; the tile no longer cites it");
  for (const heading of ["Allocated", "Legal", "Capable", "Usable", "Operational", "Work state"]) {
    assert.ok(html.includes(heading), heading);
  }
  assert.ok(html.includes("Complete formations") && html.includes("1 malformed"));
  assert.ok(html.includes("EQUIPMENT_HANDOFF_PENDING_STOCK_RETURN"));
  assert.ok(html.includes("Intrinsic manufacturing") &&
    html.includes("NO_PRODUCTION_QUEUE"));
});

test("the activity breakdown says snapshot even when everything above it is live", async () => {
  // Not a bug and not a stale read: getStatus() has no vocabulary for what a
  // flight is doing, so this band is the stored row's answer by design. The pill
  // and its note are the only thing on the page that says so.
  const panel = await bootPanel();
  const chips = panel.html("unichips");

  assert.ok(/class="src snap">snapshot</.test(chips), "the band is pilled as the snapshot's");
  assert.ok(chips.includes("only exists on the stored row"), "with the reason behind the dot");
  assert.ok(chips.includes("Hauling") && chips.includes("140"), "and the counts are drawn");
  assert.ok(chips.includes("chip hostile"), "a gate camp is marked as hostile");
});

test("an activity breakdown the bridge did answer is labelled live", async () => {
  const panel = await bootPanel({ view: universePayload({ activityBreakdownIsSnapshot: false }) });
  assert.ok(/class="src live">live</.test(panel.html("unichips")));
});

test("the health band is live-only and hides rather than drawing a stale answer", async () => {
  const live = await bootPanel();
  assert.ok(!live.hidden("unihealth"), "a live read draws it");
  assert.ok(live.html("unihealth").includes("2 / 6"), "camps against the cap the runtime reported");
  assert.ok(live.html("unihealth").includes("18 roaming groups"));

  const snap = await bootPanel({ view: universePayload({ source: "snapshot", statusAgeMs: null }) });
  assert.ok(snap.hidden("unihealth"),
    "a snapshot cannot answer for the engine's health, so the band is not drawn at all");
});

// Mission builder v1 R1/R2: the operator rows for the luMissions generators (numbers only, operator Server tab).
const MISSIONS = {
  installed: true, offers: 12, offerFaults: 0, unavailable: 1, sweepFaults: 0,
  boot: { combat: 450, combatGlobal: 810, mining: 74, stationCourier: 10, retired: 0 },
  generators: {
    shortageDelivery: { boardRows: 3, settled: 1 },
    combat: { registered: 450, offers: 7, offerFaults: 0, unavailable: 0, enabled: true, setting: "luMissionsCombatEnabled" },
    combatGlobal: { registered: 810, offers: 3, offerFaults: 0, unavailable: 0, enabled: true,
      setting: "luMissionsCombatGlobalEnabled", sharePercent: 25 },
    mining: { registered: 74, offers: 5, offerFaults: 0, enabled: true },
    stationCourier: { registered: 10, offers: 0, offerFaults: 0, enabled: false },
  },
};

test("the LU missions rows: framework totals, the boot counts and one row per kind with its switch", async () => {
  const panel = await bootPanel({ view: universePayload({ luMissions: MISSIONS }) });
  const health = panel.html("unihealth");
  assert.ok(health.includes("12 offers") && health.includes("unavailable 1"), "framework totals");
  assert.ok(health.includes("combat 450") && health.includes("combat global 810") && health.includes("mining 74") &&
    health.includes("station courier 10") && health.includes("retired 0"), "boot counts (R1)");
  assert.ok(health.includes("LU missions: combat") && health.includes("450 registered") && health.includes("offers 7"), "per kind (R2)");
  assert.ok(health.includes("LU missions: combat global") && health.includes("810 registered") && health.includes("offers 3"),
    "the global generator row (P6)");
  assert.ok(health.includes("switch on (luMissionsCombatGlobalEnabled)"), "its own switch");
  assert.ok(health.includes("switch on (luMissionsCombatEnabled)"));
  assert.ok(health.includes("switch OFF"), "a switched-off kind says so");
  assert.ok(!health.includes("shortageDelivery"), "a generator without a registered count has no row here");
  assert.ok(!health.includes("faults 1"), "no faults on a clean run");
  assert.ok(health.includes('<div class="k">LU missions</div><div class="v okv">12 offers</div>'), "a clean run draws the framework tile green");
  assert.ok(!health.includes("badv\">450 registered"), "a clean run has no red kind row");
});

test("LU missions rows: an offer fault turns the row red; missing fields are left out, never zeroed; off or absent draws nothing", async () => {
  const faulty = await bootPanel({ view: universePayload({ luMissions: { ...MISSIONS, offerFaults: 2,
    generators: { combat: { registered: 450, offers: 7, offerFaults: 2 } } } }) });
  // The framework tile and the combat row are the two that go red, and only they (the tile markup is core.js tile()).
  const bad = faulty.html("unihealth");
  assert.ok(bad.includes('<div class="k">LU missions</div><div class="v badv">12 offers</div>'), "the framework tile is bad on offer faults");
  assert.ok(bad.includes('<div class="k">LU missions: combat</div><div class="v badv">450 registered</div>'), "the combat row is bad on its faults");
  assert.ok(faulty.html("unihealth").includes("faults 2"));
  const sparse = await bootPanel({ view: universePayload({ luMissions: { installed: true, generators: { mining: { registered: 74 } } } }) });
  const html = sparse.html("unihealth");
  assert.ok(html.includes("74 registered") && !/switch (on|OFF)/.test(html), "no switch field, no switch text");
  assert.ok(!html.includes("LU missions at boot"), "no boot object, no boot tile");
  const off = await bootPanel({ view: universePayload({ luMissions: { installed: false, generators: {} } }) });
  assert.ok(off.html("unihealth").includes("not installed"));
  const none = await bootPanel({ view: universePayload({ luMissions: null }) });
  assert.ok(!none.html("unihealth").includes("LU missions"), "the service is absent: no rows");
});

test("a kind with boot content but no generator row says its switch is off", async () => {
  const panel = await bootPanel({ view: universePayload({ luMissions: { installed: true, offers: 0, offerFaults: 0, unavailable: 0,
    boot: { combat: 450, mining: 74, stationCourier: 10, retired: 0 },
    generators: { combat: { registered: 450, offers: 0, offerFaults: 0, enabled: true } } } }) });
  const health = panel.html("unihealth");
  assert.ok(health.includes("LU missions: mining") && health.includes("74 registered") && health.includes("generator off"), "mining is off");
  assert.ok(health.includes("LU missions: station courier"), "station courier is off");
  assert.ok(!/LU missions: combat[^<]*<[^>]*>[^<]*generator off/.test(health.replace(/\n/g, "")), "combat has a row, so it is not called off");
});

test("a per-kind quits counter is shown when the generator reports it, and left out when it does not", async () => {
  const withQuits = await bootPanel({ view: universePayload({ luMissions: { installed: true, offers: 5, offerFaults: 0, unavailable: 0,
    generators: { stationCourier: { registered: 10, offers: 5, offerFaults: 0, enabled: true, accepted: 4, completed: 1, quits: 3 }, mining: { registered: 74, offers: 2, offerFaults: 0, enabled: true } } } }) });
  const html = withQuits.html("unihealth");
  assert.ok(html.includes("quits 3") && html.includes("accepted 4") && html.includes("completed 1"), "the courier row shows accepted, completed and quits");
  assert.equal((html.match(/quits /g) || []).length, 1, "a kind with no counter shows none");
});

test("an economy that is not running says so instead of showing zeros", async () => {
  const panel = await bootPanel({
    view: universePayload({ economy: { running: false, reason: "livingEconomyEnabled is off" } }),
  });
  const health = panel.html("unihealth");

  assert.ok(health.includes("livingEconomyEnabled is off"), "the reason is the server's own");
  // Zero jobs and no economy are different states, and a zero would read as the
  // first when it is the second.
  assert.ok(!/Industry<\/div><div class="v">0</.test(health), "an absent economy is not zero jobs");
  assert.ok(health.includes("the economy is not running"));
});

test("nothing to show yet is a sentence rather than an empty tab", async () => {
  const panel = await bootPanel({
    view: universePayload({
      source: "snapshot",
      snapshotAvailable: false,
      statusAgeMs: null,
      message: "The living universe has never been written.",
    }),
  });

  assert.ok(panel.html("unimessage").includes("has never been written."));
  assert.ok(panel.hidden("unitotals"), "and no band is left up from a previous read");
  assert.ok(panel.hidden("unichips"));
  assert.ok(panel.hidden("unihealth"));
});

test("a changed setting posts only what changed, against the revision it was read at", async () => {
  const panel = await bootPanel();
  await panel.change({ value: "3000", dataset: { setting: "livingUniversePopulationSize" } });
  await panel.click("unisettings", { "button[data-save]": { disabled: false, dataset: {} } });

  assert.deepEqual(panel.posts, [{
    route: "api/universe/settings",
    // The revision is what makes a concurrent edit fail loudly rather than
    // overwrite; the changes object carries the one control that moved.
    body: { expectedRevision: 7, changes: { livingUniversePopulationSize: 3_000 } },
  }]);
});

test("a revision conflict is reported in the server's words, not as a save that worked", async () => {
  const panel = await bootPanel({
    answer: {
      online: true,
      error: "REVISION_CONFLICT",
      message: "Somebody else changed these while you were looking.",
      revision: 8,
      settings: settingsPayload().settings,
    },
  });
  await panel.change({ value: "3000", dataset: { setting: "livingUniversePopulationSize" } });
  await panel.click("unisettings", { "button[data-save]": { disabled: false, dataset: {} } });

  assert.ok(panel.html("unisettings").includes("Somebody else changed these while you were looking."));
});

test("pressing Apply with nothing changed sends nothing", async () => {
  const panel = await bootPanel();
  await panel.click("unisettings", { "button[data-save]": { disabled: false, dataset: {} } });
  assert.equal(panel.posts.length, 0);
});

// ---- what Server added ------------------------------------------------------

test("an old link to the Universe tab lands on Server", async () => {
  const panel = await bootPanel();
  panel.app.shell.selectTab("crews");
  panel.app.shell.selectTab("universe");
  assert.equal(panel.app.shell.tab, "server");
});

test("the population tiles draw the trend this page has watched, capped at 120 reads", async () => {
  const panel = await bootPanel();
  assert.equal(panel.app.server.trend.length, 1, "one read is one sample");
  assert.ok(!panel.html("unitotals").includes('class="spark"'), "and one point is not a line");

  let people = 1_200;
  for (let read = 0; read < 130; read += 1) {
    people += 3;
    panel.setView(universePayload({ population: { ...universePayload().population, pilots: people } }));
    await panel.app.server.pollServer();
  }
  assert.equal(panel.app.server.trend.length, panel.app.server.TREND_SAMPLES, "the ring holds 120");
  assert.equal(panel.app.server.TREND_SAMPLES, 120);
  const tiles = panel.html("unitotals");
  assert.ok(tiles.includes('<svg class="spark"'), "each tile carries its line");
  assert.ok(tiles.includes("over the last 120 reads"));
  assert.ok(tiles.includes("this page's last 120 of 120 reads"), "and the band says whose trend it is");
});

test("the road network keeps its counts and names its busiest routes and systems as links", async () => {
  const panel = await bootPanel({ view: universePayload({ routes: ROUTES }) });
  const card = panel.html("uniroutes");
  assert.ok(card.includes("The road network"));
  assert.ok(card.includes("Routes") && card.includes("Off the network"), "the counts stay");
  assert.match(card, /data-ent="system:30000142"[^>]*>Jita/, "a route's ends are links");
  assert.match(card, /data-ent="system:30002187"[^>]*>Amarr/);
  assert.ok(!card.includes(">A<"), "a quiet route is not listed");
  assert.ok(card.includes("172 inbound"), "a destination says who is still on the way");
  assert.match(card, /data-ent="system:30002659"[^>]*>Perold/, "the busiest systems come off the snapshot");
  assert.ok(card.includes("3 pirate"));
  assert.ok(card.includes('srcpill snap">snapshot'), "and are pilled as the snapshot's");
  assert.ok(card.includes('data-atlas-preset="traffic"'), "the routes themselves are on the Atlas");
  assert.ok(!card.includes("<table"), "the route tables are gone");

  assert.equal(clickMention(panel.listeners, card, "system"), "system:30000142");
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.equal(panel.app.inspector.inspectorCurrent().id, "30000142");
});

test("the Traffic preset button opens the Atlas on that preset", async () => {
  const panel = await bootPanel({ view: universePayload({ routes: ROUTES }) });
  await panel.click("ws-server", { "[data-atlas-preset]": { dataset: { atlasPreset: "traffic" } } });
  await panel.settle();
  assert.equal(panel.app.shell.tab, "atlas");
  assert.equal(panel.app.atlas.atlasPreset, "traffic");
});

test("with the server down the road network says it is live-only, and keeps the snapshot's systems", async () => {
  const panel = await bootPanel({ view: universePayload({ source: "snapshot", statusAgeMs: null }) });
  const card = panel.html("uniroutes");
  assert.ok(card.includes("live-only"), card);
  assert.match(card, /data-ent="system:30000142"/, "the busiest systems still draw");
});

test("the source line says which half answered, and its age", async () => {
  const live = await bootPanel();
  live.app.server.renderServerSource();
  assert.ok(live.html("srvsrc").includes('srcpill live">live</span> counts from the server'), live.html("srvsrc"));

  const snap = await bootPanel({ view: universePayload({ source: "snapshot", statusAgeMs: null }) });
  snap.app.server.renderServerSource();
  const line = snap.html("srvsrc");
  assert.ok(line.includes('srcpill snap">snapshot') && line.includes("00:00:08 old"), line);
  assert.ok(line.includes("live-only"), "and names what a snapshot cannot carry");
});

test("b29 save health: a red 'LU is NOT SAVING' line while persistence.notSaving is set; nothing when null or absent", async () => {
  const sinceMs = NOW_MS - 7 * 60_000;
  const down = await bootPanel({ view: universePayload({ serverTime: NOW_MS, persistence: { notSaving: {
    sinceMs, failedSaves: 3, lastError: "LIVING_UNIVERSE_<STORAGE>_SNAPSHOT_INVALID" } } }) });
  down.app.server.renderServerSource();
  const line = down.html("srvsrc");
  assert.ok(line.includes('<div class="badv notsaving"><b>LU is NOT SAVING since '), line);
  assert.ok(line.includes(new Date(sinceMs).toLocaleString()), "the local time it started");
  assert.ok(line.includes("(00:07:00 ago)") && line.includes("(3 failed saves)</b>"), line);
  assert.ok(line.includes("last error LIVING_UNIVERSE_&lt;STORAGE&gt;_SNAPSHOT_INVALID"), "the error is escaped");
  assert.ok(line.includes('srcpill live">live</span>'), "the source line stays under it");
  const one = await bootPanel({ view: universePayload({ persistence: { notSaving: { sinceMs, failedSaves: 1 } } }) });
  one.app.server.renderServerSource();
  assert.ok(one.html("srvsrc").includes("(1 failed save)</b>"), one.html("srvsrc"));
  for (const persistence of [{ notSaving: null }, null, undefined]) {
    const ok = await bootPanel({ view: universePayload(persistence === undefined ? {} : { persistence }) });
    ok.app.server.renderServerSource();
    assert.ok(!ok.html("srvsrc").includes("NOT SAVING"), `hidden for ${JSON.stringify(persistence)}`);
  }
});

test("economy health names the failed stage and item without hiding running industry", async () => {
  const panel = await bootPanel({ view: universePayload({ economy: {
    running: true, industryJobs: 31, stageFailures: { miningSettlement: {
      failures: 2, failuresSinceBoot: 2,
      lastFailure: { itemID: 'deposit<bad>', error: 'fixture <credit> refused', atMs: NOW_MS },
    } },
  } }) });
  const health = panel.html('unihealth');
  assert.ok(health.includes('Economy: miningSettlement'));
  // Owner's 2 October rule: failed attempts are lifetime history, not active items.
  assert.ok(health.includes('2 failed attempts (lifetime)'));
  assert.ok(health.includes('2 since server boot'));
  assert.ok(health.includes('last 0 s ago'));
  assert.ok(health.includes('deposit&lt;bad&gt;'));
  assert.ok(health.includes('fixture &lt;credit&gt; refused'));
  assert.ok(health.includes('31'), 'unrelated industry remains visible');
});

test("every economy failure tile shows age, UTC time and boot count, with historical failures muted", async () => {
  const oldAtMs = NOW_MS - (3 * 60 + 12) * 60 * 1000;
  const recentAtMs = NOW_MS - 5 * 60 * 1000;
  const panel = await bootPanel({ view: universePayload({ economy: {
    running: true, stageFailures: {
      miningSettlement: { failures: 604, failuresSinceBoot: 0,
        lastFailure: { itemID: "old-deposit", error: "old failure", atMs: oldAtMs } },
      oreReprocessing: { failures: 8, failuresSinceBoot: 1,
        lastFailure: { itemID: "new-boot-run", error: "failed this boot", atMs: oldAtMs } },
      freightSettlement: { failures: 3, failuresSinceBoot: 0,
        lastFailure: { itemID: "previous-boot-freight", error: "recent failure", atMs: recentAtMs } },
      "faction<shipyard>": { failures: 4,
        lastFailure: { itemID: "old-server", error: "boot count unavailable", atMs: oldAtMs } },
      factoryPlanning: { failures: 1, failuresSinceBoot: 0 },
    },
  } }) });
  const tiles = panel.html("unihealth").split('<div class="tot">');
  const stage = name => tiles.find(html => html.includes("Economy: " + name));
  const historical = stage("miningSettlement");
  assert.ok(historical.includes('class="v muted"'));
  assert.ok(historical.includes("604 failed attempts (lifetime)"));
  assert.ok(historical.includes("historical &middot; 0 since server boot"));
  assert.ok(historical.includes("last 3 h 12 m ago"));
  assert.ok(historical.includes(new Date(oldAtMs).toISOString().slice(0, 19).replace("T", " ") + " UTC"));
  for (const name of ["oreReprocessing", "freightSettlement", "faction&lt;shipyard&gt;", "factoryPlanning"]) {
    assert.ok(stage(name).includes('class="v badv"'), name + " remains visibly unresolved/recent");
    assert.ok(stage(name).includes("failed attempts (lifetime)"), name + " retains its lifetime count");
  }
  assert.ok(stage("oreReprocessing").includes("1 since server boot"));
  assert.ok(stage("freightSettlement").includes("last 5 m 0 s ago"));
  assert.ok(stage("faction&lt;shipyard&gt;").includes("failures since server boot unknown"));
  assert.ok(stage("factoryPlanning").includes("last failure time unknown"));
});

test("economy failures become historical at fifteen minutes only when this boot has no failures", async () => {
  const atMs = NOW_MS - 15 * 60 * 1000;
  const view = universePayload({ economy: { running: true, stageFailures: {
    exactlyOld: { failures: 1, failuresSinceBoot: 0, lastFailure: { atMs, itemID: "old", error: "failed" } },
    stillRecent: { failures: 1, failuresSinceBoot: 0, lastFailure: { atMs: atMs + 1, itemID: "recent", error: "failed" } },
  } } });
  const panel = await bootPanel({ view });
  const tiles = panel.html("unihealth").split('<div class="tot">');
  assert.ok(tiles.find(html => html.includes("Economy: exactlyOld")).includes('class="v muted"'));
  assert.ok(tiles.find(html => html.includes("Economy: stillRecent")).includes('class="v badv"'));
});

test("a failure's age is measured against the server's clock, not a browser that disagrees with it", async () => {
  const atMs = NOW_MS - 5 * 60 * 1000;
  const view = universePayload({ serverTime: NOW_MS, economy: { running: true, stageFailures: {
    drift: { failures: 1, failuresSinceBoot: 1, lastFailure: { atMs, itemID: "item", error: "failed" } },
  } } });
  const panel = await bootPanel({ view, nowMs: NOW_MS + 3 * 24 * 60 * 60 * 1000 });
  const tile = panel.html("unihealth").split('<div class="tot">').find(html => html.includes("Economy: drift"));
  assert.ok(tile.includes("last 5 m 0 s ago"), tile);
});

test("held mining deposits get their own tile, and none when nothing is held", async () => {
  const held = await bootPanel({ view: universePayload({ economy: { running: true, heldMiningDeposits: 2, pendingMiningDeposits: 0 } }) });
  assert.ok(held.html("unihealth").includes("Ore held"));
  const none = await bootPanel({ view: universePayload({ economy: { running: true, heldMiningDeposits: 0 } }) });
  assert.ok(!none.html("unihealth").includes("Ore held"));
});


test("set-aside and waiting refinery runs and factory jobs get tiles, and none when there are none", async () => {
  const titles = ["Refinery runs set aside", "Refinery runs waiting", "Factory jobs set aside"];
  const one = await bootPanel({ view: universePayload({ economy: { running: true,
    refineryRunsSetAside: 1, refineryRunsWaiting: 2, factoryJobsSetAside: 3 } }) });
  for (const [index, title] of titles.entries()) {
    assert.ok(one.html("unihealth").includes(`<div class="k">${title}</div><div class="v badv">${index + 1}</div>`), title);
  }
  for (const note of ["checked once per server start; the log names up to 20 at each server start",
    "ore taken, not all minerals delivered for over 1 h"]) {
    assert.ok(one.html("unihealth").includes(note), note);
  }
  const none = await bootPanel({ view: universePayload({ economy: { running: true } }) });
  for (const title of titles) assert.ok(!none.html("unihealth").includes(title), title);
});

function trainingSpeedSetting(value = 1) {
  return { id: "skillTrainingSpeed", label: "Skill training speed", kind: "multiplier", value,
    choices: [1, 2, 5, 10, 25, 50, 100], minimum: 0, maximum: 1000,
    configFile: "config/gameplay.json", source: "config/gameplay.json", shadowed: false,
    note: "Changes training live and keeps earned SP." };
}

// Skill training speed is drawn in the Sandbox slide-over; open it over Server.
async function openTraining(panel) {
  assert.equal(panel.app.shell.selectTab("sandbox"), true);
  await panel.settle(); await panel.settle();
  return panel;
}

test("skill speed renders active multiplier, presets and a decimal custom field", async () => {
  const panel = await openTraining(await bootPanel({ settings: settingsPayload({ settings: [trainingSpeedSetting(2.5)] }) }));
  const html = panel.html("sandtraining");
  assert.match(html, /Active: 2.5x/);
  for (const value of [1, 2, 5, 10, 25, 50, 100]) assert.ok(html.includes('>' + value + 'x</option>'));
  assert.match(html, /type="number"[^>]*data-setting="skillTrainingSpeed"/);
  assert.match(html, /max="1000"/); assert.match(html, /step="any"/);
});

test("custom skill speed uses the guarded settings Apply and shows the active answer", async () => {
  const panel = await openTraining(await bootPanel({
    settings: settingsPayload({ settings: [trainingSpeedSetting()] }),
    answer: { online: true, settings: [trainingSpeedSetting(2.5)], revision: 8,
      applied: [{ id: "skillTrainingSpeed", value: 2.5, message: "Active skill training speed: 2.5x." }], refused: [] },
  }));
  await panel.change({ value: "2.5", dataset: { setting: "skillTrainingSpeed" } }, "input[data-setting]", "sandtraining");
  await panel.click("sandtraining", { "button[data-save]": { disabled: false, dataset: {} } });
  assert.deepEqual(panel.posts, [{ route: "api/universe/settings", body: { expectedRevision: 7, changes: { skillTrainingSpeed: 2.5 } } }]);
  assert.match(panel.html("sandtraining"), /Active skill training speed: 2.5x/);
});


test("Sandbox owns the skill training multiplier and its Apply control; Server no longer shows it", async () => {
  const panel = await bootPanel({ settings: settingsPayload({ settings: [trainingSpeedSetting()] }) });
  const workspace = panel.app.shell.WORKSPACES.find((entry) => entry.label === "Server");
  assert.ok(workspace, "Server is a named Monitor workspace");
  panel.app.shell.selectTab(workspace.id);
  await panel.settle(); await panel.settle();
  assert.ok(!panel.html("unisettings").includes("Skill training speed"), "Server -> Settings no longer draws it");
  assert.ok(!panel.html("unisettings").includes('data-setting="skillTrainingSpeed"'));
  await openTraining(panel);
  assert.match(panel.html("sandtraining"), /Skill training speed/);
  assert.match(panel.html("sandtraining"), /data-save/);
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(path.join(__dirname, "panel.html"), "utf8");
  assert.ok(html.includes('data-ws="' + workspace.id + '" aria-selected="false">Server</button>'));
  const sandbox = html.slice(html.indexOf('<aside class="slideover" id="sandbox"'));
  assert.ok(sandbox.indexOf('id="sandtraining"') > 0 && sandbox.indexOf('id="sandtraining"') < sandbox.indexOf("</aside>"),
    "training settings belong to the Sandbox slide-over");
  const server = html.slice(html.indexOf('<section id="ws-' + workspace.id + '"'));
  assert.ok(!server.slice(0, server.indexOf("</section>\n")).includes("sandtraining"));
});


test("env-shadowed training speed shows the active value and disables both controls", async () => {
  const setting = { ...trainingSpeedSetting(5), shadowed: true, source: "env" };
  const panel = await openTraining(await bootPanel({ settings: settingsPayload({ settings: [setting] }) }));
  const html = panel.html("sandtraining");
  assert.match(html, /Active: 5x/); assert.match(html, /env wins/);
  assert.match(html, /<select[^>]+data-setting="skillTrainingSpeed"[^>]+disabled/);
  assert.match(html, /<input[^>]+data-setting="skillTrainingSpeed"[^>]+disabled/);
});


test("custom 5000x request confirms and renders the server-clamped active 1000x value", async () => {
  const settings = settingsPayload({ settings: [trainingSpeedSetting()] });
  const active = trainingSpeedSetting(1000);
  const panel = await openTraining(await bootPanel({ settings,
    answer: { online: true, settings: [active], revision: 8,
      applied: [{ id: "skillTrainingSpeed", value: 1000, message: "Active skill training speed: 1000x." }], refused: [] },
  }));
  await panel.change({ value: "5000", dataset: { setting: "skillTrainingSpeed" } }, "input[data-setting]", "sandtraining");
  await panel.click("sandtraining", { "button[data-save]": { disabled: false, dataset: {} } });
  assert.deepEqual(panel.posts, [{ route: "api/universe/settings", body: { expectedRevision: 7, changes: { skillTrainingSpeed: 5000 } } }]);
  assert.match(panel.html("sandtraining"), /Active skill training speed: 1000x/);
  // The next settings GET is the authoritative post-save value, as in a live panel.
  Object.assign(settings, { revision: 8, settings: [active] });
  await panel.app.server.pollTrainingSettings();
  assert.match(panel.html("sandtraining"), /Active: 1000x/);
  assert.ok(!panel.html("sandtraining").includes("Active: 5000x"));
});


// ---- trade wars (market lane C) ----
// The card reads the economy projection's factionMarkets.tradeWars rows: one line per campaign with who
// fights whom and where, the goods, the budget spent, the war score the market moved, the time left and
// the top movers. It is live-only like the rest of the health band, and hides itself with no campaigns.
const DAY_MS = 86_400_000;
function tradeWarRow(overrides = {}) {
  return {
    id: "tw:500001:500002:10000002:1", factionID: 500001, factionName: "Caldari State",
    enemyFactionID: 500002, enemyFactionName: "Minmatar Republic", regionID: 10000002,
    goods: 20, status: "open", closeReason: null, openedAtMs: NOW_MS - 2 * DAY_MS,
    endsAtMs: NOW_MS + 4 * DAY_MS, daysLeftMs: 4 * DAY_MS,
    budgetISK: 1_000_000, spentISK: 250_000, spentPercent: 25,
    score: { soldThroughAsks: 60, boughtThroughBids: 29, total: 89 },
    topMovers: [{ typeID: 34, units: 60, typeName: "Tritanium" }],
    ...overrides,
  };
}
function economyWithWars(wars) {
  return { running: true, activeJobs: 1, stations: 2, industryJobs: 0, stockRows: 0,
    pendingMiningDeposits: 0, factionMarkets: { factions: [], tradeWars: wars } };
}

test("the trade-wars card names the pair, region, goods, budget, score, time left and top movers, and hides with no war", async () => {
  const panel = await bootPanel({ view: universePayload({ economy: economyWithWars([tradeWarRow()]) }) });
  const health = panel.html("unihealth");
  assert.match(health, /Trade wars/);
  assert.match(health, /Caldari State/);
  assert.match(health, /Minmatar Republic/);
  assert.match(health, /Region 10000002/, "no starmap is loaded in the test, so the region falls back to its ID");
  assert.match(health, /20/);
  assert.match(health, /25%/);
  assert.match(health, /250[,\s ]000/, "the spent and budget ISK are drawn with separators");
  assert.match(health, /89/, "the war score is drawn");
  assert.match(health, /4d 00:00:00 left/);
  assert.match(health, /Tritanium 60u/);
  // The same page with no campaign at all: the card is absent, not an empty table. (This half would
  // pass vacuously on the base tree, which has no card at all; the assertions above are what bite there.)
  const quiet = await bootPanel({ view: universePayload({ economy: economyWithWars([]) }) });
  assert.ok(!quiet.html("unihealth").includes("Trade wars"), "no campaigns: no card");
});

test("a closed campaign is drawn as closed with its reason, not as an open war", async () => {
  const panel = await bootPanel({ view: universePayload({ economy: economyWithWars([
    tradeWarRow({ id: "tw:old", status: "closed", closeReason: "BUDGET", daysLeftMs: 0, score: { total: 44 } }),
  ]) }) });
  const health = panel.html("unihealth");
  assert.match(health, /closed \(budget\)/);
  assert.match(health, /no campaign is open/);
});

const { SOURCES, settingSourceConfig } = require("../../server/tests/helpers/settingSourceConfig");
for (const { layer, source } of SOURCES.filter((entry) => entry.shadowed)) {
  test("real " + layer + " layer warns on and disables the Real ships and Gate camps controls", async (t) => {
    const f = settingSourceConfig(t, layer);
    const service = require("../../server/src/_secondary/luMonitor/server");
    const settings = service.__testing.readUniverseSettings({ config: f.config });
    const panel = await bootPanel({ settings: { ...settings, online: true } });
    const html = panel.html("unisettings");
    for (const id of ["maxMaterializedGlobal", "gateCampsEnabled"]) {
      const control = html.split("<label").find((part) => part.includes('data-setting="' + id + '"')).split("</label>")[0];
      assert.ok(control.includes(source + " wins"), control);
      assert.match(control, new RegExp('<select[^>]+data-setting="' + id + '"[^>]+disabled'));
    }
    assert.deepEqual(panel.posts, []);
  });
}

// ---- C34: Corp recruitment rate slider (0.5x-10x, step 0.5, in Sandbox alongside Skill training) ----
function realUniverseSettings({ rate = 1, rateSource = "default", populationTarget = 5000 } = {}) {
  const service = require("../../server/src/_secondary/luMonitor/server");
  const seams = {
    config: {
      skillTrainingSpeed: 2.5,
      livingUniverseMaxMaterializedGlobal: 360,
      livingConflictRoamingEnabled: true,
      playerCorpRecruitmentRate: rate,
      getConfigDefinitions() {
        return [
          { key: "skillTrainingSpeed", configFile: "gameplay" },
          { key: "livingUniverseMaxMaterializedGlobal", configFile: "xeve" },
          { key: "livingConflictRoamingEnabled", configFile: "xeve" },
          { key: "playerCorpRecruitmentRate", configFile: "xeve" },
        ];
      },
      getConfigStateSnapshot() {
        return { sources: { playerCorpRecruitmentRate: rateSource } };
      },
    },
    livingUniverse: { getStatus: () => ({ populationTarget }) },
  };
  return { ...service.__testing.readUniverseSettings(seams), online: true };
}

test("C34 row 1: recruitment rate renders as a 0.5-10x step-0.5 slider with tied label, updates live in place without card redraw, and first Apply saves", async () => {
  const settings = realUniverseSettings({ rate: 1 });
  const after = realUniverseSettings({ rate: 2.5 });
  const panel = await openTraining(await bootPanel({
    settings,
    answer: { ...after, applied: [{ id: "recruitmentRate", value: 2.5, message: "Recruitment rate set to 2.5." }], refused: [] },
  }));
  const sandNode = panel.nodes.get("sandtraining");
  const html = panel.html("sandtraining");
  assert.match(html, /<label[^>]*for="uni-recruitmentRate"[^>]*>/, "label tied to input by id");
  assert.match(html, /<input type="range" id="uni-recruitmentRate" data-setting="recruitmentRate" min="0\.5" max="10" step="0\.5" value="1" aria-valuetext="1x">/, html);
  assert.match(html, /<output[^>]*id="uni-val-recruitmentRate"[^>]*for="uni-recruitmentRate"[^>]*>1x<\/output>/, "live value readout next to slider");
  assert.doesNotMatch(html, /<select[^>]*data-setting="recruitmentRate"/, "old dropdown is gone");
  assert.doesNotMatch(html, /<input type="number"[^>]*data-setting="recruitmentRate"/, "old number box is gone");

  // Unfocused track press + drag (input) updates live controls in place WITHOUT redrawing #sandtraining innerHTML.
  const aria = {};
  sandNode.innerHTML = "<!-- no-redraw-sentinel -->";
  await panel.input({
    value: "2.5",
    dataset: { setting: "recruitmentRate" },
    setAttribute(k, v) { aria[k] = v; },
  }, "input[data-setting]", "sandtraining");
  assert.equal(sandNode.innerHTML, "<!-- no-redraw-sentinel -->", "input on unfocused slider does not redraw the card");
  assert.equal(panel.nodes.get("uni-val-recruitmentRate").textContent, "2.5x", "live readout shows 2.5x while dragging");
  assert.equal(aria["aria-valuetext"], "2.5x");
  assert.match(panel.nodes.get("uni-dirty-recruitmentRate").innerHTML, /class="unidirty">changed</);
  assert.equal(panel.nodes.get("sandtraining button[data-save]").disabled, false, "Apply enables in place");
  assert.equal(panel.posts.length, 0, "dragging alone does not save");

  // Mouseup change event also updates in place without queuing a held redraw that would break the first Apply click.
  await panel.change({
    value: "2.5",
    dataset: { setting: "recruitmentRate" },
    setAttribute(k, v) { aria[k] = v; },
  }, "input[data-setting]", "sandtraining");
  assert.equal(sandNode.innerHTML, "<!-- no-redraw-sentinel -->", "change on slider does not redraw the card");

  // First Apply click after drag posts once.
  await panel.click("sandtraining", { "button[data-save]": { disabled: false, dataset: {} } });
  assert.deepEqual(panel.posts, [{
    route: "api/universe/settings",
    body: { expectedRevision: settings.revision, changes: { recruitmentRate: 2.5 } },
  }]);
});

test("C34 row 2: an off-step saved value (1.3) is shown truly and never rounded or saved by opening the page", async () => {
  const settings = realUniverseSettings({ rate: 1.3 });
  const panel = await openTraining(await bootPanel({ settings }));
  const html = panel.html("sandtraining");
  assert.match(html, /Active: 1\.3x/, "active text preserves 1.3x");
  assert.match(html, /<input type="range"[^>]*data-setting="recruitmentRate"[^>]*value="1\.3"/, "slider attribute keeps 1.3");
  assert.match(html, /<output[^>]*id="uni-val-recruitmentRate"[^>]*>1\.3x<\/output>/, "readout keeps 1.3x without rounding");
  assert.doesNotMatch(html, /class="unidirty"/, "opening the page does not mark 1.3 dirty");
  assert.match(html, /<button class="applybtn" data-save disabled>/, "Apply stays disabled");

  await panel.click("sandtraining", { "button[data-save]": { disabled: false, dataset: {} } });
  assert.equal(panel.posts.length, 0, "opening and pressing Apply sends nothing");

  // Saving an unrelated Sandbox setting must not drag recruitmentRate along.
  await panel.change({ value: "5", dataset: { setting: "skillTrainingSpeed" } }, "input[data-setting]", "sandtraining");
  await panel.click("sandtraining", { "button[data-save]": { disabled: false, dataset: {} } });
  assert.deepEqual(panel.posts, [{
    route: "api/universe/settings",
    body: { expectedRevision: settings.revision, changes: { skillTrainingSpeed: 5 } },
  }]);
});

test("C34 row 3: saving the slider posts the same recruitmentRate field to api/universe/settings", async () => {
  const settings = realUniverseSettings({ rate: 1 });
  const after = realUniverseSettings({ rate: 2.5 });
  const panel = await openTraining(await bootPanel({
    settings,
    answer: { ...after, applied: [{ id: "recruitmentRate", value: 2.5, message: "Recruitment rate set to 2.5." }], refused: [] },
  }));
  await panel.input({ value: "2.5", dataset: { setting: "recruitmentRate" } }, "input[data-setting]", "sandtraining");
  await panel.click("sandtraining", { "button[data-save]": { disabled: false, dataset: {} } });

  assert.deepEqual(panel.posts, [{
    route: "api/universe/settings",
    body: { expectedRevision: settings.revision, changes: { recruitmentRate: 2.5 } },
  }]);
  assert.match(panel.html("sandtraining"), /Recruitment rate set to 2\.5\./);
});

test("C34 row 4: an env-shadowed recruitment slider is disabled, says what wins, and ignores edits", async () => {
  const panel = await openTraining(await bootPanel({ settings: realUniverseSettings({ rate: 3, rateSource: "env" }) }));
  const html = panel.html("sandtraining");
  assert.match(html, /class="unislider-field shadowed"/, "shadowed styling applied");
  assert.match(html, /env wins/, "names the overriding source");
  assert.match(html, /<input type="range"[^>]*data-setting="recruitmentRate"[^>]*disabled>/, "slider is disabled");

  await panel.input({ value: "8", dataset: { setting: "recruitmentRate" } }, "input[data-setting]", "sandtraining");
  await panel.change({ value: "8", dataset: { setting: "recruitmentRate" } }, "input[data-setting]", "sandtraining");
  await panel.click("sandtraining", { "button[data-save]": { disabled: false, dataset: {} } });
  assert.equal(panel.posts.length, 0, "shadowed slider ignores edits and posts nothing");
  assert.doesNotMatch(panel.html("sandtraining"), /class="unidirty"/);
});

test("C34 row 5: skill training speed control HTML stays byte-for-byte identical", async () => {
  const EXPECTED_SKILL_TRAINING_HTML =
    '<label class=""><span class="k">Skill training speed &middot; Active: 2.5x' +
    '<i class="i" title="Changes training live and keeps earned SP. Written to config/gameplay.json.">i</i></span>' +
    '<select data-setting="skillTrainingSpeed"><option value="1">1x</option><option value="2">2x</option>' +
    '<option value="5">5x</option><option value="10">10x</option><option value="25">25x</option>' +
    '<option value="50">50x</option><option value="100">100x</option><option value="custom" selected>Custom</option></select>' +
    '<input type="number" data-setting="skillTrainingSpeed" min="0.01" max="1000" step="any"' +
    ' aria-label="Custom skill training speed multiplier" value="2.5"></label>';
  const setting = { ...trainingSpeedSetting(2.5), minimum: 0.01 };
  const panel = await openTraining(await bootPanel({ settings: settingsPayload({ settings: [setting] }) }));
  const match = panel.html("sandtraining").match(/<label[\s\S]*?<\/label>/);
  assert.ok(match, "skill training renders a label control");
  assert.strictEqual(match[0], EXPECTED_SKILL_TRAINING_HTML);
  const serverSkill = realUniverseSettings().settings.find((entry) => entry.id === "skillTrainingSpeed");
  assert.equal(serverSkill.control, undefined, "skillTrainingSpeed carries no slider marker");
});

test("C34 row 6: recruitment slider lives in Sandbox only, removed from Server -> Settings, with plain sentence", async () => {
  const panel = await openTraining(await bootPanel({ settings: realUniverseSettings({ rate: 1 }) }));
  const settingsHtml = panel.html("unisettings");
  const sandboxHtml = panel.html("sandtraining");

  assert.ok(!settingsHtml.includes("recruitmentRate"), "removed from Server -> Settings");
  assert.ok(!settingsHtml.includes("Corporation recruitment"), "heading is not in Server -> Settings");
  assert.ok(sandboxHtml.includes("<h3>Corporation recruitment</h3>"), "has Corporation recruitment heading in Sandbox");
  assert.match(sandboxHtml, /<p class="uninote">[^<]*apply to join player corporations[^<]*<\/p>/i,
    "shows a plain-English sentence next to the slider");
  assert.equal((sandboxHtml.match(/data-setting="recruitmentRate"/g) || []).length, 1, "rendered once in Sandbox");
  assert.ok(sandboxHtml.includes('data-setting="skillTrainingSpeed"'), "sits alongside Skill training speed in Sandbox");
});
