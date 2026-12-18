"use strict";
/**
 * The Conflict workspace, mounted as the browser runs it.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelConflict.test.js
 *
 * Who is fighting whom: engagements with both sides as fleets, the hunts and
 * the hottest systems, every corporation's losses, and the alliance war. Three
 * old homes met here, and their cases came with them:
 *
 *   - Territory's Hunts view (the Territory tab): an abandoned hunt says why it
 *     was abandoned, and an old hunt is visibly old rather than gone.
 *   - The Alliances tab: the one view with no fallback, where "not running",
 *     "running but not stood up" and "a quiet war" must stay three messages, and
 *     "virtual", "3/5 hulls" and "spawn failed" three different fleets.
 *   - Industry's Losses view: a killboard that ends in an invoice. Cluster-wide
 *     here, and joined to the demands a loss raised once narrowed to one
 *     corporation, because the economy projects its demands per owner.
 */

const test = require("node:test");
const assert = require("node:assert");

const { clickMention, createFakeDocument, mountModules } = require("./panelDom.js");

const NOW = 1_770_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function territoryPayload(overrides = {}) {
  return {
    online: true,
    ok: true,
    available: true,
    serverTime: NOW,
    windowMs: 6 * HOUR,
    halfLifeMs: HOUR,
    eventWeights: { loss: 3, sighting: 2, threat: 2, hunt: 1 },
    areas: [
      { systemID: 30002659, systemName: "Perold", security: 0.3, weight: 4.7,
        losses: 1, sightings: 2, threatReports: 1, hunts: 1,
        lastActivityAtMs: NOW - 4 * MINUTE, ageMs: 4 * MINUTE, corporationIDs: [1000001] },
      { systemID: 30000142, systemName: "Jita", security: 0.9, weight: 0.4,
        losses: 1, sightings: 0, threatReports: 0, hunts: 0,
        lastActivityAtMs: NOW - 5 * HOUR, ageMs: 5 * HOUR, corporationIDs: [] },
    ],
    areaCount: 2,
    hunts: [{
      huntID: "pirate-hunt:f-1:1", leaderFlightID: "f-1", corporationID: 1000001,
      corporationName: "Guristas Production", status: "active", phase: "stalking",
      reason: "waiting-for-support-or-better-odds",
      startedAtMs: NOW - 2 * MINUTE, changedAtMs: NOW - MINUTE, untilMs: NOW + 3 * MINUTE,
      ageMs: 2 * MINUTE, homeSystemID: 30000142, contactSystemID: 30002659,
      home: { systemID: 30000142, systemName: "Jita", security: 0.9 },
      contactSystem: { systemID: 30002659, systemName: "Perold", security: 0.3 },
      supportFlightIDs: ["f-2"], supportCount: 1, retries: 0, initialHulls: 3,
      estimate: { strength: 12, reward: 4_000_000, score: 0.82 },
      contact: {
        source: "gate", certainty: "confirmed", systemID: 30002659, systemName: "Perold",
        observedAtMs: NOW - 30_000, expiresAtMs: NOW + 30_000, ageMs: 30_000, expired: false,
      },
      journey: {
        kind: "pirate_hunt", status: "outbound", stage: "travel",
        dueAtMs: NOW + 45_000, etaMs: 45_000, jumpsRemaining: 1,
        origin: { systemID: 30000142, systemName: "Jita", security: 0.9 },
        destination: { systemID: 30002659, systemName: "Perold", security: 0.3 },
      },
      pursuit: { jumps: 2, untilMs: NOW + 3 * MINUTE, lastEvidenceAtMs: NOW - 30_000 },
      trace: [
        { atMs: NOW - 2 * MINUTE, phase: "stalking", reason: "scout-discovery", ageMs: 2 * MINUTE },
        { atMs: NOW - MINUTE, phase: "stalking",
          reason: "waiting-for-support-or-better-odds", ageMs: MINUTE },
      ],
    }, {
      huntID: "pirate-hunt:f-9:0", leaderFlightID: "f-9", corporationID: 1000001,
      corporationName: "Guristas Production", status: "ended", phase: "returning",
      reason: "outmatched-disengage",
      startedAtMs: NOW - 20 * MINUTE, changedAtMs: NOW - 12 * MINUTE, untilMs: NOW - 10 * MINUTE,
      ageMs: 12 * MINUTE, homeSystemID: 30000142, contactSystemID: 30002659,
      home: { systemID: 30000142, systemName: "Jita", security: 0.9 },
      contactSystem: { systemID: 30002659, systemName: "Perold", security: 0.3 },
      supportFlightIDs: [], supportCount: 0, retries: 1, initialHulls: 4,
      estimate: { strength: 30, reward: 9_000_000, score: 0.4 },
      contact: {
        source: "scan", certainty: "approximate", systemID: 30002659, systemName: "Perold",
        observedAtMs: NOW - 22 * MINUTE, expiresAtMs: NOW - 21 * MINUTE,
        ageMs: 22 * MINUTE, expired: true,
      },
      journey: null, pursuit: null,
      trace: [
        { atMs: NOW - 20 * MINUTE, phase: "stalking", reason: "scout-discovery", ageMs: 20 * MINUTE },
        { atMs: NOW - 12 * MINUTE, phase: "returning",
          reason: "outmatched-disengage", ageMs: 12 * MINUTE },
      ],
    }],
    huntCount: 2,
    activeHuntCount: 1,
    protection: [{
      flightID: "f-blind", corporationID: 1000002, corporationName: "Deep Core Mining",
      systemID: 30002659, systemName: "Perold", security: 0.3,
      status: "waiting-for-threat-assessment", covered: false, guardFlightIDs: [], guards: [],
      preventive: false, startedAtMs: 0, escortKind: null,
      reports: [{ id: "e-2", source: "witness", systemID: 30002659, systemName: "Perold",
        corporationID: 1000002, observedAtMs: NOW - MINUTE, expiresAtMs: NOW + 29 * MINUTE,
        ageMs: MINUTE, expired: false, strength: null }],
      threatReportCount: 1, unknownThreat: true,
    }, {
      flightID: "f-covered", corporationID: 1000002, corporationName: "Deep Core Mining",
      systemID: 30000142, systemName: "Jita", security: 0.9,
      status: "protection-enroute", covered: true, guardFlightIDs: ["f-guard"],
      guards: [{ flightID: "f-guard", status: "outbound", arrived: false,
        dueAtMs: NOW + 90_000, etaMs: 90_000, systemID: 30000142, systemName: "Jita", security: 0.9 }],
      preventive: false, startedAtMs: NOW - MINUTE, escortKind: "traffic_escort",
      reports: [], threatReportCount: 0, unknownThreat: false,
    }],
    protectionCount: 2,
    uncoveredCount: 1,
    unknownThreatCount: 1,
    sightings: [{
      heldByFlightID: "f-1", slot: "hunt", source: "gate", certainty: "confirmed",
      systemID: 30002659, systemName: "Perold", security: 0.3, exitSystemID: 30000142,
      exitSystem: { systemID: 30000142, systemName: "Jita", security: 0.9 },
      locationKind: "gate", observedAtMs: NOW - 30_000, expiresAtMs: NOW + 30_000,
      ageMs: 30_000, expired: false,
    }],
    sightingCount: 1,
    liveSightingCount: 1,
    diagnostics: [{
      flightID: "f-1", corporationID: 1000001, corporationName: "Guristas Production",
      systemID: 30002659, systemName: "Perold", security: 0.3, phase: "in_space",
      materialized: true, role: "hunt-leader", huntID: "pirate-hunt:f-1:1",
      lastTransitionReason: "hunting-witnessed-off-route-gate", lastError: null,
    }],
    diagnosticCount: 1,
    forces: { available: 12, committed: 5, grounded: 2, total: 19 },
    forcesByCorporation: [{
      corporationID: 1000001, corporationName: "Guristas Production",
      available: 12, committed: 5, grounded: 2, total: 19,
      shortfall: { pilots: 40, withHullGaps: 6, hullCoveragePercent: 85 },
    }],
    territories: [{
      corporationID: 1000001, corporationName: "Guristas Production",
      factionID: 500010, factionName: "Guristas Pirates", pirateFactionKey: "guristas",
      registeredHQStationID: 60003760, operationalHQStationID: 60003761,
      // The SDE join the map needs and the table never did: a station ID is not
      // a place a marker can be put.
      registeredHQStationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
      registeredHQSystemID: 30000142,
      headquartersReason: "Operational HQ scores higher for legal local resource and hauling access",
      headquartersDisagree: true,
      rejected: [{ stationID: 60003770, reason: "Unsuitable faction geography or security" }],
      bases: [
        { kind: "headquarters", stationID: 60003761, stationName: "Perold V - Moon 1",
          systemID: 30002659, systemName: "Perold", security: 0.3, permission: "owned",
          hosted: false, operatingSystemIDs: [30002659, 30000142],
          supportPath: [], supplyStatus: null,
          reason: "4 resource routes, 2 hauling routes within 4 jumps" },
        { kind: "outpost", stationID: 60003762, stationName: "Jita IV - Moon 4",
          systemID: 30000142, systemName: "Jita", security: 0.9,
          permission: "explicit-allied-hosting", hosted: true,
          // A Guristas base in a Caldari Navy station: hosting that crosses a
          // faction line, which is the kind the map marks.
          hostedOutsideFaction: true, hostCorporationName: "Caldari Navy",
          hostingReason: "Standing agreement with the station owner",
          operatingSystemIDs: [30000142], supportPath: [30002659, 30000142],
          supplyStatus: "planned-connection",
          reason: "1 resource route, 1 hauling route within 4 jumps" },
      ],
    }],
    territoryCount: 1,
    ...overrides,
  };
}

function fleet(overrides = {}) {
  return {
    fleetID: "amarr-mining-1",
    role: "mining",
    activity: "mining",
    state: "working",
    systemID: 30_002_187,
    systemName: "Amarr",
    beltName: "Amarr VIII - Asteroid Belt 1",
    awayFromHome: false,
    materialized: true,
    hulls: 3,
    expectedHulls: 5,
    spawnFailed: false,
    cargoVolumeM3: 12_500,
    cargoFillPercent: 62,
    ...overrides,
  };
}

function alliancePayload(overrides = {}) {
  return {
    online: true,
    running: true,
    bootstrapped: true,
    alliances: [{
      allianceName: "Amarr Loyalists",
      allianceTicker: "AMR",
      homeSystemName: "Amarr",
      homeSecurity: 1,
      fortizarStructureID: 1_040_000_000_001,
      enemyTicker: "CAL",
      fleetCounts: { mining: { live: 1, cap: 3 }, defence: { live: 0, cap: 2 }, raid: { live: 1, cap: 2 } },
      fleets: {
        mining: [fleet()],
        raid: [fleet({
          fleetID: "amarr-raid-1", role: "raid", activity: "raiding", state: "engaging",
          systemName: "Tama", beltName: null, awayFromHome: true,
          cargoVolumeM3: 0, cargoFillPercent: 0,
        })],
      },
      totalOreUnits: 480_000,
      totalOreVolumeM3: 4_800,
      deliveryCount: 12,
      inTransitOreVolumeM3: 1_250,
      stats: { raidsDispatched: 4, defencesDispatched: 2, fleetsSpawned: 9, fleetsLost: 1, hullsLost: 6 },
    }],
    ...overrides,
  };
}

// ---- the loss ring ---------------------------------------------------------
//
// One corporation's three losses (a campaign loss with a demand part-filled, a
// player kill re-shipped, and a grid loss the economy refused a demand for), and
// a second corporation's one, which only the cluster list carries.

const LOSS_ROWS = [
  {
    lostAtMs: NOW - 240_000, actorID: "a-9", pilotName: "Ranno Vekkander", pilotCharacterID: 98000009,
    role: "hauler", shipTypeID: 648, shipName: "Badger", corporationID: 1000002,
    corporationName: "Ishukone Watch", factionName: "Caldari State", homeStationID: 60000001,
    systemID: 30002780, systemName: "Malkalen", security: 0.6,
    cause: "conflict", encounterID: "enc-40118", encounterKind: "regional_campaign_engagement",
    campaignName: "Guristas raid", opponentName: "Guristas Production",
    killerCharacterID: 0, killerName: null, flightID: "f-haul-9",
  },
  {
    lostAtMs: NOW - 1_620_000, actorID: "a-4", pilotName: "Kirtan Osimo", pilotCharacterID: 98000004,
    role: "escort", shipTypeID: 621, shipName: "Caracal", corporationID: 1000002,
    corporationName: "Ishukone Watch", factionName: "Caldari State", homeStationID: 60000001,
    systemID: 30002781, systemName: "Ohkunen", security: 0.3,
    cause: "conflict", encounterID: "enc-40092", encounterKind: "pirate_interdiction",
    campaignName: null, opponentName: "Guristas Production",
    killerCharacterID: 90000001, killerName: "Jorunn Ilkanen", flightID: null,
  },
  {
    lostAtMs: NOW - 172_800_000, actorID: "a-2", pilotName: null, pilotCharacterID: 0,
    role: "miner", shipTypeID: 17478, shipName: "Retriever", corporationID: 1000002,
    corporationName: "Ishukone Watch", factionName: "Caldari State", homeStationID: 60000001,
    systemID: 30002780, systemName: "Malkalen", security: 0.6,
    cause: "physical", encounterID: "flight-loss:f-2:1", encounterKind: null,
    campaignName: null, opponentName: null, killerCharacterID: 0, killerName: null, flightID: null,
  },
];

const OTHER_LOSS = {
  lostAtMs: NOW - 600_000, actorID: "b-1", pilotName: "Sefa Deteis", pilotCharacterID: 98000011,
  role: "miner", shipTypeID: 17478, shipName: "Retriever", corporationID: 1000045,
  corporationName: "Dodixie Freight", factionName: "Gallente Federation", homeStationID: 60011866,
  systemID: 30002659, systemName: "Perold", security: 0.3,
  cause: "physical", encounterID: "flight-loss:g:1", encounterKind: null,
  campaignName: null, opponentName: null, killerCharacterID: 0, killerName: null, flightID: null,
};

function lossesPayload(overrides = {}) {
  return {
    online: true, ok: true, available: true, serverTime: NOW,
    total: 4, lastDay: 3, playerCredited: 1, limit: 500, retentionMs: 30 * 24 * HOUR,
    rows: [LOSS_ROWS[0], OTHER_LOSS, LOSS_ROWS[1], LOSS_ROWS[2]],
    ...overrides,
  };
}

// The per-corporation read the narrowed list joins against: the same rows,
// and the demands they raised.
function industryPayload({ corporationID = 0, source } = {}) {
  const detail = corporationID === 1000002 ? {
    corporationID: 1000002, corporationName: "Ishukone Watch", known: true,
    lost: {
      available: true, total: 3, lastDay: 2, playerCredited: 1,
      limit: 500, retentionMs: 30 * 24 * HOUR, rows: LOSS_ROWS,
    },
    demands: [
      { demandID: "r-1", status: "pending", shipName: "Caracal", shipTypeID: 621, requestedUnits: 3,
        fulfilledUnits: 1, createdAtMs: NOW - 1_320_000, encounterID: null, actorID: null, valueISK: 0 },
      { demandID: "r-2", status: "pending", shipName: "Badger", shipTypeID: 648, requestedUnits: 13,
        fulfilledUnits: 8, createdAtMs: NOW - 240_000, encounterID: "enc-40118", actorID: "a-9", valueISK: 18_400_000 },
      { demandID: "r-3", status: "fulfilled", shipName: "Caracal", shipTypeID: 621, requestedUnits: 9,
        fulfilledUnits: 9, createdAtMs: NOW - 1_620_000, encounterID: "enc-40092", actorID: "a-4", valueISK: 6_100_000 },
    ],
  } : null;
  return { ok: true, running: true, serverTime: NOW, source, corporations: [], detail };
}

// ---- the fights --------------------------------------------------------------

function conflictsPayload(overrides = {}) {
  return {
    online: true, ok: true, available: true, serverTime: NOW,
    encounters: [{
      encounterID: "LUC-88213", phase: "active", kind: "ambush", battleClass: "skirmish",
      shipCount: 7, observed: true, endsAtMs: NOW + 130_000, endsInSeconds: 130,
      systemID: 30002659, systemName: "Perold", security: 0.3,
    }],
    ...overrides,
  };
}

const FLEETS = {
  online: true, ok: true, available: true, matched: 3,
  fleets: [
    { flightID: "f-raid", family: "pirate_raid", phase: "in_space", homeCorporationID: 1000001,
      homeCorporationName: "Guristas Production", homeFactionName: "Guristas Pirates",
      currentSystemID: 30002659, pilotCount: 4, members: [], encounterID: "LUC-88213" },
    { flightID: "f-navy", family: "security_patrol", phase: "in_space", homeCorporationID: 1000035,
      homeCorporationName: "Caldari Navy", homeFactionName: "Caldari State",
      currentSystemID: 30002659, pilotCount: 3, members: [], encounterID: "LUC-88213" },
    { flightID: "f-elsewhere", family: "miner", phase: "duty", homeCorporationID: 1000002,
      homeCorporationName: "Ishukone Watch", homeFactionName: "Caldari State",
      currentSystemID: 30000142, pilotCount: 5, members: [], encounterID: null },
  ],
};

async function bootPanel({
  view = territoryPayload(), war = alliancePayload(), fights = conflictsPayload(),
  losses = lossesPayload(), industry = industryPayload,
} = {}) {
  const state = { view, war, fights, losses };
  const requested = [];
  const asked = [];
  const { document, nodes, listeners } = createFakeDocument();
  const context = {
    console, Date, Math, JSON, URL, URLSearchParams,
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
      const route = String(url).split("?", 1)[0];
      asked.push(String(url));
      if (route === "api/territory") requested.push(String(url));
      const query = new URLSearchParams(String(url).split("?")[1] || "");
      const body = route === "api/territory" ? state.view
        : route === "api/alliance" ? state.war
          : route === "api/conflicts" ? state.fights
            : route === "api/fleets" ? FLEETS
              : route === "api/losses" ? state.losses
                : route === "api/industry" ? industry({ corporationID: Number(query.get("corporationID")) || 0 })
                  : route === "api/art" ? { available: false, chrome: [] }
                    : route === "api/hiring" ? { online: true, pilots: [] }
                      : { available: false, nowMs: 1, dbPath: "-", namesLoaded: true, contracts: [], message: "-" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);

  const settle = async (times = 2) => {
    for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();
  app.shell.selectTab("conflict");
  await settle(4);

  // The cards bind their listeners to containers rather than to the controls
  // they repaint, so firing one is how a test presses a button. The stub's
  // nodes answer `closest` with null, so the event carries its own.
  const fire = async (nodeID, type, target) => {
    for (const handler of listeners.get(nodeID + ":" + type) || []) handler({ target });
    await settle(3);
  };

  return {
    app,
    settle,
    requested,
    asked,
    nodes,
    listeners,
    set(key, next) { state[key] = next; },
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    async selectView(name) {
      await fire("terrbar", "click", {
        closest: (selector) => (selector === "button[data-terrview]" ? { dataset: { terrview: name } } : null),
      });
    },
    async clickHunt(huntID) {
      await fire("terrbody", "click", {
        closest: (selector) => (selector === "tr[data-hunt]" ? { dataset: { hunt: huntID } } : null),
      });
    },
    async chooseWindow(value) {
      await fire("terrbar", "change", { id: "terrwindow", value: String(value) });
    },
    // The loss bar's controls, which Conflict listens for on the workspace.
    async lossFilter(id, value) {
      await fire("ws-conflict", "change", { id, value: String(value), closest: () => null });
    },
  };
}

// Numbers with their thousands separators taken out: toLocaleString in a vm
// context need not agree with this process about the separator.
function plain(html) {
  return String(html).replace(/(\d)[,\s  ](?=\d{3}\b)/g, "$1");
}

// ---- the workspace -----------------------------------------------------------

test("old links to Territory and Alliances land on Conflict", async () => {
  const panel = await bootPanel();
  for (const old of ["territory", "alliances"]) {
    panel.app.shell.selectTab("crews");
    panel.app.shell.selectTab(old);
    assert.equal(panel.app.shell.tab, "conflict", old);
  }
});

test("the headline strip counts fights, losses, hunts, the hottest system and the war", async () => {
  const panel = await bootPanel();
  const strip = panel.html("confstrip");
  assert.ok(strip.includes("Engagements now") && strip.includes("7 ships in them"), strip);
  assert.ok(strip.includes("Lost 24h") && strip.includes("every corporation's"));
  assert.ok(strip.includes("Hunts active"));
  assert.match(strip, /data-ent="system:30002659"[^>]*>Perold/, "the hottest system is a link");
  assert.ok(strip.includes("heat 4.7"));
  assert.ok(strip.includes("AMR"), "the war is named by its tickers");
});

test("the source line says the reads are live, and names any that went down", async () => {
  const panel = await bootPanel();
  panel.app.conflict.renderConflictSource();
  assert.ok(panel.html("confsrc").includes('srcpill live">live'), panel.html("confsrc"));
  assert.ok(panel.html("confsrc").includes("no snapshot half"), "and that there is no game store half to fall back to");

  panel.set("war", { online: false, error: "connect ECONNREFUSED" });
  panel.set("losses", { online: false, error: "connect ECONNREFUSED" });
  await panel.app.conflict.pollConflict();
  const line = panel.html("confsrc");
  assert.ok(line.includes('srcpill down">down') && line.includes("alliance war") && line.includes("losses"), line);
  assert.ok(line.includes("showing the last read of each"));
});

// ---- engagements -------------------------------------------------------------

test("an engagement names both sides, each as fleets that open in the inspector", async () => {
  const panel = await bootPanel();
  const engage = panel.html("engage");
  assert.ok(engage.includes("Guristas Pirates") && engage.includes("Caldari State"), engage);
  assert.match(engage, /data-ent="fleet:f-raid"/);
  assert.match(engage, /data-ent="fleet:f-navy"/);
  assert.ok(!engage.includes("f-elsewhere"), "a fleet in no encounter is on neither side");
  assert.ok(engage.includes('class="vs"'));
  assert.ok(engage.includes("LUC-88213") && engage.includes("witnessed"));
  assert.match(engage, /data-ent="system:30002659"/);
  assert.equal(clickMention(panel.listeners, engage, "fleet"), "fleet:f-raid");
  await panel.settle(4);
  assert.equal(panel.app.inspector.inspectorCurrent().id, "f-raid");
});

test("the fleets are walked only while there is a fight to pair them to", async () => {
  const quiet = await bootPanel({ fights: conflictsPayload({ encounters: [] }) });
  assert.ok(quiet.html("engage").includes("Nobody is fighting anywhere right now"));
  assert.ok(!quiet.asked.some((url) => url.startsWith("api/fleets")), quiet.asked.join(" "));
  assert.ok(!quiet.asked.some((url) => url.startsWith("api/pilots")), "and nothing reads the pilot list");

  const busy = await bootPanel();
  assert.ok(busy.asked.includes("api/fleets?all=1"));
});

test("a fight nobody in the population is in says so rather than drawing an empty side", async () => {
  const panel = await bootPanel({
    fights: conflictsPayload({ encounters: [{ ...conflictsPayload().encounters[0], encounterID: "LUC-1" }] }),
  });
  assert.ok(panel.html("engage").includes("Neither side is a fleet the population lists"));
});

test("a stopped server keeps the last fights up and says they may be over", async () => {
  const panel = await bootPanel();
  panel.set("fights", { online: false, error: "gone" });
  await panel.app.conflict.pollConflict();
  const engage = panel.html("engage");
  assert.ok(engage.includes("The bridge is down: gone.") && engage.includes("may be over"), engage);
  assert.ok(engage.includes("LUC-88213"), "the last read is still drawn");
});

// ---- hunts (the Territory tab's) ---------------------------------------------

test("the hunts card opens on its hunts, and each hunt's state opens its ledger", async () => {
  const panel = await bootPanel();
  assert.strictEqual(panel.app.hunts.territoryView, "hunts");
  const body = panel.html("terrbody");
  assert.ok(body.includes("Guristas Production"), body);
  const bar = panel.html("terrbar");
  const views = [...bar.matchAll(/data-terrview="([^"]+)"/g)].map((match) => match[1]);
  assert.deepStrictEqual(views, ["hunts", "calls"]);
  assert.ok(/<div class="subnav">[^]*terr-window[^]*<\/div>/.test(bar), "the window picker sits on the view row");

  assert.match(body, /data-ent="hunt:pirate-hunt:f-1:1"[^>]*>active/, "the state opens the ledger");
  assert.ok(body.includes("Last step") && body.includes("waiting-for-support-or-better-odds"),
    "with the ledger's newest step on the row");
  assert.equal(clickMention(panel.listeners, body, "hunt"), "hunt:pirate-hunt:f-1:1");
  await panel.settle(4);
  assert.equal(panel.app.inspector.inspectorCurrent().type, "hunt");
});

test("old activity is drawn as old rather than dropped", async () => {
  const stale = territoryPayload();
  stale.hunts[1] = { ...stale.hunts[1], changedAtMs: NOW - 5 * HOUR, ageMs: 5 * HOUR };
  const panel = await bootPanel({ view: stale });
  const body = panel.html("terrbody");
  assert.ok(body.includes("outmatched-disengage"), "the old hunt is still listed");
  assert.ok(body.includes("aged"), "with the class the stylesheet dims it by");
  assert.ok(/05:00:00 ago/.test(body), "and how long ago it was");
});

test("an abandoned hunt says why, once you open it", async () => {
  const panel = await bootPanel();
  const collapsed = panel.html("terrbody");
  assert.ok(collapsed.includes("outmatched-disengage"), "the terminal reason is on the row without opening it");
  assert.ok(!collapsed.includes("scout-discovery"), "the steps are not, until asked for");

  await panel.clickHunt("pirate-hunt:f-9:0");
  const opened = panel.html("terrbody");
  assert.ok(opened.includes("scout-discovery"), "opening it shows every step it took");
  assert.ok(opened.includes("outmatched-disengage"));
  assert.ok(opened.includes("score 0.40"), "and why the target was judged worth chasing");
});

test("a contact that has expired is labelled, not hidden", async () => {
  const panel = await bootPanel();
  const body = panel.html("terrbody");
  assert.ok(body.includes("current"), "the live hunt's contact is current");
  assert.ok(body.includes("expired"), "the finished one's is expired and still shown");
  assert.ok(body.includes("00:22:00 ago"), "with its own age beside it");
});

test("the hunts strip counts unanswered calls and grounded forces", async () => {
  const panel = await bootPanel();
  const bar = panel.html("terrbar");
  assert.ok(bar.includes("Unanswered calls"));
  assert.ok(bar.includes("12 free") && bar.includes("2 grounded"));
  assert.ok(bar.includes("warnv"), "and colours the counts that mean something is wrong");
});

test("changing the window re-asks the server for it", async () => {
  const panel = await bootPanel();
  const before = panel.requested.length;
  await panel.chooseWindow(HOUR);
  assert.ok(panel.requested.length > before, "a narrower window is a new read");
  assert.ok(panel.requested[panel.requested.length - 1].includes("window=" + HOUR));
});

test("re-selecting the view does not re-ask the server", async () => {
  const panel = await bootPanel();
  const before = panel.requested.length;
  await panel.selectView("hunts");
  await panel.selectView("hunts");
  assert.strictEqual(panel.requested.length, before, "every view is drawn from the one payload already in hand");
});

test("a runtime without the territorial read says so instead of drawing zeros", async () => {
  const panel = await bootPanel({
    view: {
      online: true, ok: true, available: false,
      reason: "This tree has no Living Universe territorial runtime, so there is no recorded activity to report.",
      areas: [], hunts: [], protection: [], sightings: [], diagnostics: [], territories: [], forces: null,
    },
  });
  assert.ok(panel.html("terrmessage").includes("no Living Universe territorial runtime"));
  assert.strictEqual(panel.html("terrbody"), "", "and nothing is drawn beneath it");
  assert.strictEqual(panel.html("terrbar"), "");
  assert.strictEqual(panel.html("hotsys"), "", "nor a hottest-systems card with no heat to rank");
});

test("a bridge that went down keeps the last hunts report up", async () => {
  const panel = await bootPanel();
  const before = panel.html("terrbody");
  assert.ok(before.includes("Guristas Production"));
  panel.set("view", { online: false });
  await panel.app.hunts.pollHunts();
  await panel.settle();
  assert.strictEqual(panel.html("terrbody"), before, "the last good report is still up");
  assert.strictEqual(panel.html("terrmessage"), "");
});

test("an empty cluster says nothing happened rather than showing a blank table", async () => {
  const panel = await bootPanel({
    view: territoryPayload({
      areas: [], areaCount: 0, hunts: [], huntCount: 0, activeHuntCount: 0,
      protection: [], protectionCount: 0, uncoveredCount: 0, unknownThreatCount: 0,
      diagnostics: [], diagnosticCount: 0, territories: [], territoryCount: 0,
    }),
  });
  assert.ok(panel.html("terrbody").includes("No pirate corporation has declared a hunt"));
  assert.ok(panel.html("hotsys").includes("Nothing has happened anywhere inside the window"));
});

// ---- hottest systems ---------------------------------------------------------

test("the hottest systems say how their heat is counted, hottest first", async () => {
  const panel = await bootPanel();
  const hot = panel.html("hotsys");
  assert.ok(hot.includes("loss 3") && hot.includes("sighting 2") && hot.includes("hunt 1"),
    "the event weights are the server's, stated: " + hot);
  assert.ok(hot.includes("half-life 01:00:00") && hot.includes("window 06:00:00"));
  assert.ok(hot.indexOf("Perold") < hot.indexOf("Jita"), "hottest first");
  assert.match(hot, /data-ent="system:30002659"/);
  assert.ok(hot.includes('class="irow aged"'), "five hours old is drawn as old");
});

// ---- the alliance war (the Alliances tab's) ----------------------------------

test("a war fleet's system opens in the inspector", async () => {
  const panel = await bootPanel();
  assert.equal(clickMention(panel.listeners, panel.html("allycards"), "system"), "system:30002187");
  await panel.settle(4);
  assert.equal(panel.app.inspector.inspectorCurrent().id, "30002187");
});

test("an alliance card names the war it is in and the ore it has brought home", async () => {
  const panel = await bootPanel();
  const cards = panel.html("allycards");
  assert.ok(cards.includes("Amarr Loyalists") && cards.includes("[AMR]"));
  assert.ok(cards.includes("Home: Amarr (1.0)"), "the home system carries its security");
  assert.ok(cards.includes("at war with CAL"), "and who it is fighting");
  assert.ok(/480.?000 units/.test(cards) && /4.?800 m&sup3;/.test(cards), "the ore ledger is drawn");
  assert.ok(cards.includes("Mining 1/3") && cards.includes("Defence 0/2"), "every role gets a count against its cap");
  assert.ok(cards.includes("Hulls lost 6"), "and the war statistics are there");
  assert.ok(!cards.includes("undefined"));
  assert.ok(!cards.includes("NaN"));
});

test("the war card's Stage a battle opens the Sandbox, in the warning colour", async () => {
  const panel = await bootPanel();
  const cards = panel.html("allycards");
  assert.match(cards, /class="ibtn warnact" data-sandbox="battle"/, cards);
  for (const handler of panel.listeners.get("document:click") || []) {
    handler({ target: { closest: (selector) => (selector === "[data-sandbox]"
      ? { dataset: { sandbox: "battle" } } : null) }, preventDefault() {} });
  }
  assert.equal(panel.app.sandbox.sandboxOpen, true);
  assert.equal(panel.nodes.get("sandbox").hidden, false);
});

test("the three things the Hulls column can mean stay three different things", async () => {
  const panel = await bootPanel({
    war: alliancePayload({
      alliances: [{
        ...alliancePayload().alliances[0],
        fleets: {
          mining: [
            fleet({ fleetID: "real", materialized: true, hulls: 3, expectedHulls: 5 }),
            fleet({ fleetID: "virtual", materialized: false }),
            fleet({ fleetID: "broken", materialized: false, spawnFailed: true, retryInMs: 12_000 }),
          ],
        },
      }],
    }),
  });
  const cards = panel.html("allycards");
  assert.ok(cards.includes("3/5 hulls"), "a materialized fleet counts its hulls");
  assert.ok(cards.includes("virtual"), "an unmaterialized one says so rather than showing 0/5");
  assert.ok(cards.includes("spawn failed, retry 12s"), "and a failed spawn names itself and its retry");
  assert.ok(cards.includes("ally-broken"), "with a class the stylesheet can colour it by");
});

test("a war fleet away from home is placed by system, not only by belt", async () => {
  const panel = await bootPanel();
  const cards = panel.html("allycards");
  assert.ok(cards.includes("Amarr VIII - Asteroid Belt 1"), "a fleet at home is placed on its belt");
  assert.ok(cards.includes("Tama"), "and one away from home is placed by system");
  assert.ok(cards.includes("ally-fighting"), "an engaging fleet is marked as such");
});

test("ore is shown for the war fleets that carry it and left off the ones that do not", async () => {
  const panel = await bootPanel();
  const cards = panel.html("allycards");
  assert.ok(/12.?500 m&sup3; \(62%\)/.test(cards), "the miner's hold is drawn");
  assert.ok(!cards.includes("0 m&sup3; (0%)"));
});

test("a stopped alliance AI explains itself instead of showing an empty war", async () => {
  const panel = await bootPanel({ war: alliancePayload({ running: false, reason: "allianceAiEnabled is off", alliances: [] }) });
  const message = panel.html("allymessage");
  assert.ok(message.includes("allianceAiEnabled is off"));
  assert.ok(message.includes("keeps its war in memory"), "and why off is not the same as empty");
  assert.equal(panel.html("allycards"), "", "and no card is left over");
  assert.ok(panel.html("confstrip").includes(">off<"), "the strip says off too");
});

test("an alliance war the bridge never answered says why there is nothing, not that it is empty", async () => {
  const panel = await bootPanel({ war: { online: false, error: "connect ECONNREFUSED" } });
  assert.ok(panel.html("allymessage").includes("The bridge is down"), panel.html("allymessage"));
  assert.ok(panel.html("allymessage").includes("nothing to show until the server is back"));
});

test("running but not yet stood up is its own message, not an empty page", async () => {
  const panel = await bootPanel({ war: alliancePayload({ bootstrapped: false, alliances: [] }) });
  const message = panel.html("allymessage");
  assert.ok(message.includes("has not finished standing its alliances up"));
  assert.ok(message.includes("[AllianceAI]"), "and points at the log line to look for");
});

test("a quiet war draws the card and says no fleets are standing", async () => {
  const panel = await bootPanel({ war: alliancePayload({ alliances: [{ ...alliancePayload().alliances[0], fleets: {} }] }) });
  const cards = panel.html("allycards");
  assert.ok(cards.includes("Amarr Loyalists"), "the alliance is still there");
  assert.ok(cards.includes("No fleets standing."), "it simply has nothing in the field");
});

test("an alliance with no fortizar is flagged rather than left blank", async () => {
  const panel = await bootPanel({
    war: alliancePayload({
      alliances: [{
        ...alliancePayload().alliances[0],
        fortizarStructureID: null, homeSystemName: null, homeSecurity: null, enemyTicker: null,
      }],
    }),
  });
  const cards = panel.html("allycards");
  assert.ok(cards.includes("no fortizar"), "the absence is named");
  assert.ok(cards.includes("Home: unknown"), "and an unnamed home says unknown, not undefined");
  assert.ok(!cards.includes("undefined"));
  assert.ok(!cards.includes("at war with"), "an alliance with no enemy is not at war with nobody");
});

test("a bridge that went down keeps the last war up rather than blanking it", async () => {
  const panel = await bootPanel();
  const before = panel.html("allycards");
  assert.ok(before.includes("Amarr Loyalists"));
  panel.set("war", { online: false });
  await panel.app.allianceWar.pollAllianceWar();
  await panel.settle();
  assert.equal(panel.html("allycards"), before, "the last good war is still up");
  assert.equal(panel.html("allymessage"), "", "and nothing new was said about it");
});

// ---- losses (Industry's Losses view) -----------------------------------------

test("an older bridge's cluster list carries every corporation's losses, unpriced and saying so", async () => {
  const panel = await bootPanel();
  assert.ok(panel.asked.includes("api/losses"), "the unnarrowed list is the cluster read");
  const table = panel.html("losstable");
  assert.ok(table.includes("Ishukone Watch") && table.includes("Dodixie Freight"), "both corporations");
  assert.match(table, /data-ent="corp:1000045"/);
  assert.match(table, /data-ent="pilot:a-9" data-ent-tab="fit"/, "a pilot opens on its fit");
  assert.match(table, /data-ent="fleet:f-haul-9"/, "and a pilot still flying names its fleet");
  assert.match(table, /data-ent="system:30002780"/);
  assert.ok(!table.includes("Cost to replace"), "an unpriced list draws no cost column rather than a column of nothing");
  assert.ok(table.includes('data-loss-corp="1000002"'), "each row offers the narrowing");
  assert.ok(panel.html("lossmessage").includes("narrow to one"));
  const strip = plain(panel.html("lossstrip"));
  assert.ok(strip.includes("unread") && strip.includes("Corporations"), strip);
  assert.ok(strip.includes("Kept in the log"));
  const bar = panel.html("lossbar");
  assert.ok(bar.includes('id="losscorp"') && bar.includes("Dodixie Freight"), "the picker lists who has lost a hull");
});

test("#578: while the replacement costs are being computed the Losses tab says so (not 'economy off', not 'unread')", async () => {
  const warming = lossesPayload({
    replacementCosts: { available: false, warming: true, reason: "Replacement costs are being computed (the industry index is being rebuilt); they appear on the next read." },
    rows: [{ ...LOSS_ROWS[0], replacement: null }],
  });
  const panel = await bootPanel({ losses: warming });
  const message = plain(panel.html("lossmessage"));
  assert.match(message, /Replacement costs are being computed/);
  assert.doesNotMatch(message, /economy is off|unread/i);
});

test("the cluster list prices every corporation's losses without narrowing", async () => {
  const priced = lossesPayload({
    replacementCosts: { available: true, reason: null },
    rows: [
      { ...LOSS_ROWS[0], replacement: { demandID: "r-2", status: "pending", valueISK: 18_400_000,
        requestedUnits: 13, fulfilledUnits: 8 } },
      { ...OTHER_LOSS, replacement: { demandID: "r-9", status: "fulfilled", valueISK: 30_000_000,
        requestedUnits: 5, fulfilledUnits: 5, pilotIssued: true } },
      { ...LOSS_ROWS[1], replacement: null },
      { ...LOSS_ROWS[2], replacement: null },
    ],
  });
  const panel = await bootPanel({ losses: priced });
  assert.ok(!panel.asked.some((url) => url.startsWith("api/industry?corporationID=")), "no per-corporation read");
  const table = panel.html("losstable");
  assert.ok(table.includes("Cost to replace"), "the cost column is on the cluster list");
  assert.ok(table.includes("18.4M") && table.includes("30.0M"), "both corporations' losses are priced: " + table);
  assert.ok(table.includes("re-shipped") && table.includes("8 / 13"), "and their replacement progress drawn");
  assert.ok(table.includes("no retained demand match"), "a loss with no demand says so");
  assert.ok(table.includes('data-loss-corp="1000045"'), "narrowing is still offered");
  const strip = plain(panel.html("lossstrip"));
  assert.ok(strip.includes("48.4M") && strip.includes("2 of 4 raised a demand"), strip);
  assert.ok(strip.includes("Re-shipped"));
  assert.equal(panel.html("lossmessage"), "", "nothing to explain");
});

test("narrowed to a corporation, the list is a killboard that ends in an invoice", async () => {
  const panel = await bootPanel();
  const before = panel.asked.length;
  await panel.lossFilter("losscorp", 1000002);
  assert.ok(panel.asked.slice(before).includes("api/industry?corporationID=1000002"),
    "narrowing reads that corporation's detail, which carries its demands");

  const strip = plain(panel.html("lossstrip"));
  assert.ok(strip.includes("Lost 24h"));
  assert.ok(strip.includes("1 in Guristas raid"), "the strip names the campaign that took the most");
  assert.ok(strip.includes("Replacement cost"));
  assert.ok(strip.includes("24.5M"), "the cost is the demands' own valueISK, added up");
  assert.ok(strip.includes("2 of 3 raised a demand"), "and the loss with no demand is counted as such");
  assert.ok(strip.includes("Re-shipped"));
  assert.ok(strip.includes("Worst system"));
  assert.ok(strip.includes("Malkalen"));

  const table = panel.html("losstable");
  for (const heading of ["When", "Hull", "Pilot", "Role", "Corporation", "Where", "Sec", "How", "Cost to replace", "Replacement"]) {
    assert.ok(table.includes(heading), `the log carries the "${heading}" column`);
  }
  assert.ok(table.includes('class="cause conflict"') && table.includes("Guristas raid"), "a campaign loss names the campaign");
  assert.ok(table.includes("Guristas Production"), "and who was on the other side");
  assert.ok(table.includes('class="cause player"') && table.includes("Jorunn Ilkanen"), "a player's final blow names the player");
  assert.ok(table.includes('class="cause physical"'), "a grid loss is its own kind");
  assert.ok(table.includes("Ohkunen"));
  assert.ok(table.includes('class="sec lo">0.3'));
  assert.ok(table.includes("Ranno Vekkander"));
  assert.ok(table.includes("reconciled away"), "a pilot the population has since forgotten is said, not guessed");
  assert.ok(!table.includes("Dodixie Freight"), "only this corporation's");
  assert.ok(table.includes("18.4M"));
  assert.ok(table.includes("8 / 13"), "a part-filled demand shows its progress");
  assert.ok(table.includes("staged, awaiting credit"), "fulfilment alone is not boarding (owner #253 rule)");
  assert.ok(!table.includes("re-shipped"), "no issued custody is in the narrowed fixture");
  assert.ok(table.includes("no retained demand match"), "and a loss the economy refused is the honest gap");
  assert.ok(!table.includes("undefined"));
  assert.ok(!table.includes("NaN"));

  const roll = panel.html("lossroll");
  assert.ok(roll.includes("By hull"));
  assert.ok(roll.includes("Where"));
  assert.ok(roll.includes("haulers, Guristas raid") || roll.includes("haulers, Guristas Production"),
    "a system says what mostly dies there and to what");
  assert.ok(roll.includes("escorts, players"));
  assert.ok(panel.html("lossbar").includes("Ishukone Watch"), "the picker still names the corporation it is on");
});

test("the loss filters narrow the log, the strip and the rollups together, and ask nothing", async () => {
  const panel = await bootPanel();
  await panel.lossFilter("losscorp", 1000002);
  const before = panel.asked.length;
  await panel.lossFilter("losscause", "player");
  let table = panel.html("losstable");
  assert.ok(table.includes("Kirtan Osimo"));
  assert.ok(!table.includes("Ranno Vekkander"));
  assert.ok(!panel.html("lossroll").includes("Badger"), "the rollups follow the filter");
  await panel.lossFilter("losscause", "all");
  await panel.lossFilter("losswin", "day");
  table = panel.html("losstable");
  assert.ok(table.includes("Badger"));
  assert.ok(!table.includes("Retriever"), "two days ago is outside the last 24 hours");
  await panel.lossFilter("losswin", "all");
  await panel.lossFilter("lossq", "retriever");
  table = panel.html("losstable");
  assert.ok(table.includes("Retriever"));
  assert.ok(!table.includes("Badger"));
  await panel.lossFilter("lossq", "nothing like this");
  assert.ok(panel.html("losstable").includes("No loss matches that."));
  assert.equal(panel.asked.length, before, "filtering asks the server nothing");
});

test("losses are live only, and a snapshot read says so rather than drawing a quiet cluster", async () => {
  const panel = await bootPanel({
    industry: (options) => {
      const payload = industryPayload({ ...options, source: "snapshot" });
      if (payload.detail) payload.detail.lost = { available: false, error: null, rows: [], total: 0, lastDay: 0 };
      return payload;
    },
  });
  await panel.lossFilter("losscorp", 1000002);
  const message = panel.html("lossmessage");
  assert.ok(message.includes("not in the game store"), "the reason is the true one: " + message);
  assert.ok(!panel.html("losstable").includes("No hull of this corporation"), "and no empty log is drawn as a finding");
  assert.ok(panel.html("lossbar").includes('id="losscorp"'), "and the way back out is still on screen");

  const cluster = await bootPanel({
    losses: { online: true, available: false, rows: [], total: 0, reason: "This runtime keeps no loss log." },
  });
  assert.ok(cluster.html("lossmessage").includes("keeps no loss log"));
});
