"use strict";
/**
 * The Atlas, mounted as the browser runs it.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelAtlas.test.js
 *
 * The Atlas is the one map left on the panel. It replaced four: the Map tab, the
 * Territory tab's map view, the map beside the Fitting ring, and the Author tab.
 * The assertions those four carried moved here with their content:
 *
 *   the key, the three tiers and the old-server fallbacks (panelMap.test.js and
 *   panelMapZoom.test.js), against the Overview preset that reproduces the Map
 *   tab's look;
 *
 *   the scope picker, the fills, the legend, the population walks and the
 *   exact-positions caveat (the map half of panelTerritory.test.js), against the
 *   Territory preset;
 *
 *   authoring (panelAuthor.test.js), now a mode of this stage.
 *
 * What did not move is what went to the inspector in the navigation phase: the
 * pinned-system card, the crew list under it, the pinned-fleet card and every
 * teleport button on them. panelInspector.test.js covers the inspector's system,
 * fleet and pilot views and its one teleport; the claim card's facts are the
 * corporation's Territory tab, asserted below.
 *
 * The canvas itself is panelTerritoryMapPaint.test.js's, which boots this same
 * stage with a recording context. Where a case here needs frames -- the tiers --
 * it uses the same bargain: a context that records what was asked of it.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { createFakeDocument, createFakeStorage, mountModules } = require("./panelDom.js");

const NOW = 1_770_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ---------------------------------------------------------------------------
// Fixtures: the Territory map's, which the claim-layer cases were written on.
// ---------------------------------------------------------------------------

function territoryPayload(overrides = {}) {
  return {
    online: true, ok: true, available: true, serverTime: NOW,
    windowMs: 6 * HOUR, halfLifeMs: HOUR,
    eventWeights: { loss: 3, sighting: 2, threat: 2, hunt: 1 },
    areas: [
      { systemID: 30002659, systemName: "Perold", security: 0.3, weight: 4.7,
        losses: 1, sightings: 2, threatReports: 1, hunts: 1,
        lastActivityAtMs: NOW - 4 * MINUTE, ageMs: 4 * MINUTE, corporationIDs: [1000001] },
    ],
    hunts: [],
    territories: [{
      corporationID: 1000001, corporationName: "Guristas Production",
      factionID: 500010, factionName: "Guristas Pirates", pirateFactionKey: "guristas",
      registeredHQStationID: 60003760, operationalHQStationID: 60003761,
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
          hostedOutsideFaction: true, hostCorporationName: "Caldari Navy",
          hostingReason: "Standing agreement with the station owner",
          operatingSystemIDs: [30000142], supportPath: [30002659, 30000142],
          supplyStatus: "planned-connection",
          reason: "1 resource route, 1 hauling route within 4 jumps" },
      ],
    }],
    ...overrides,
  };
}

// [systemID, x, y, security, regionID, constellationID, name]
const STARMAP = {
  width: 400, height: 400,
  systems: [
    [30002659, 100, 100, 0.3, 10000033, 20000376, "Perold"],
    [30000142, 156, 100, 0.9, 10000002, 20000020, "Jita"],
    [30002510, 212, 100, 0.4, 10000033, 20000376, "Amamake"],
    [30002053, 300, 260, -0.2, 10000030, 20000330, "Bosena"],
  ],
  edges: [[0, 1], [1, 2], [2, 3]],
  regions: [[10000033, 150, 100, 3, "Heimatar"], [10000002, 156, 100, 1, "The Forge"]],
  counts: { systemsOnMap: 4, jumps: 3 },
  namesLoaded: true,
};

const PILOT_SYSTEMS = {
  ok: true, available: true, matched: 9,
  matchedInSpace: 4, matchedMaterialized: 1, matchedDocked: 5,
  systems: [
    { systemID: 30002659, pilots: 6, inSpace: 3, materialized: 1, docked: 3 },
    { systemID: 30002510, pilots: 3, inSpace: 1, materialized: 0, docked: 2 },
  ],
  homeSystems: [{ systemID: 30002659, pilots: 9 }],
  corporation: null,
};

const LIVE = Date.now();
const FLEETS = [
  {
    flightID: "f-miner", family: "miner", phase: "mission_transit", activity: "mission_outbound",
    homeCorporationID: 1000001, homeCorporationName: "Guristas Production", homeSystemID: 30000142,
    currentSystemID: 30002659, nextSystemID: 30002510,
    routeSystemIDs: [30000142, 30002659, 30002510], routeIndex: 1,
    destinationSystemID: 30002510, destinationArrived: false, materialized: false, pilotCount: 3,
    members: [{ actorID: "a-1", hull: "Retriever", shipTypeID: 17478, role: "miner", carryingCargo: false },
      { actorID: "a-2", hull: "Retriever", shipTypeID: 17478, role: "miner", carryingCargo: false },
      { actorID: "a-3", hull: "Procurer", shipTypeID: 17480, role: "lead", carryingCargo: false }],
    nextTransitionAtMs: LIVE + 42_000,
    virtualTravel: { phase: "mission_transit", startedAtMs: LIVE - 38_000, arrivesAtMs: LIVE + 42_000, durationMs: 80_000 },
    journey: { kind: "mining_expedition", status: "outbound", stage: "travel", startedAtMs: LIVE - 5 * MINUTE },
    expedition: null, ore: [], roaming: null, encounterID: null, contactFlightIDs: [], guardFlightIDs: [],
    escortsFlightID: null, lastTransitionReason: "mission-journey-gate",
  },
  {
    flightID: "f-camp", family: "pirate", phase: "gate_dwell", activity: "gate_camp",
    homeCorporationID: 1000001, homeCorporationName: "Guristas Production", homeSystemID: 30000142,
    currentSystemID: 30002510, nextSystemID: 0, routeSystemIDs: [], routeIndex: -1,
    materialized: false, pilotCount: 2,
    members: [{ actorID: "a-4", hull: "Worm", shipTypeID: 17930, role: "lead", carryingCargo: false },
      { actorID: "a-5", hull: "Worm", shipTypeID: 17930, role: "wing", carryingCargo: false }],
    nextTransitionAtMs: LIVE + 10 * MINUTE, virtualTravel: null, journey: null, expedition: null, ore: [],
    roaming: { phase: "camping", gateID: 50000001 }, encounterID: null,
    contactFlightIDs: [], guardFlightIDs: [], escortsFlightID: null, lastTransitionReason: null,
  },
  {
    flightID: "f-raid", family: "pirate", phase: "warping_across_system", activity: "combat",
    homeCorporationID: 1000001, homeCorporationName: "Guristas Production", homeSystemID: 30000142,
    currentSystemID: 30002053, nextSystemID: 0, routeSystemIDs: [], routeIndex: -1,
    materialized: true, pilotCount: 4,
    members: [{ actorID: "a-6", hull: "Gila", shipTypeID: 17715, role: "lead", carryingCargo: false }],
    nextTransitionAtMs: 0, virtualTravel: null, journey: null, expedition: null, ore: [],
    roaming: { phase: "transit", gateID: 0 }, encounterID: "enc-1",
    contactFlightIDs: [], guardFlightIDs: [], escortsFlightID: null, lastTransitionReason: null,
  },
];

// [pilots, real hulls, hostiles, camps], keyed by system. Perold is the busy one.
const TRAFFIC = {
  nowMs: NOW, available: true, updatedAtMs: NOW, ageMs: 4000, stale: false,
  systemsWithTraffic: 2,
  traffic: { 30002659: [9, 1, 7, 2], 30000142: [11, 2, 0, 0] },
};

// A crew on contract, standing in Amamake: what the "You & your crews" layer rings.
const CONTRACTS = {
  available: true, nowMs: NOW, dbPath: "-", namesLoaded: true, errors: [], totals: {},
  contracts: [{
    contractID: "c-1", isActive: true, serial: 1, crewName: "Blue Wing",
    location: { currentSystem: { id: 30002510, name: "Amamake", security: 0.4 } },
  }],
};

function fleetsFor(url, fleets) {
  const params = new URL(String(url), "http://x/").searchParams;
  const corp = params.get("corp") || "";
  return {
    ok: true, available: true, serverTime: NOW,
    fleets: fleets.filter((row) => !corp || row.homeCorporationName === corp ||
      String(row.homeCorporationID) === corp),
  };
}

// /api/fleet: one fleet by flight ID, out of the same rows.
function fleetFor(url, fleets) {
  const id = new URL(String(url), "http://x/").searchParams.get("id") || "";
  const fleet = fleets.find((row) => String(row.flightID) === id) || null;
  return { ok: true, available: true, serverTime: NOW, flightID: id, fleet,
    status: fleet ? "active" : "gone", systemID: fleet ? fleet.currentSystemID : 0 };
}

// Two corporations of one faction, so a faction scope has something to be a
// union of.
function twoCorporations() {
  return territoryPayload({
    territories: [
      {
        corporationID: 1000059, corporationName: "Six Kin Development",
        factionID: 500002, factionName: "Minmatar Republic", pirateFactionKey: null,
        headquartersReason: "Registered HQ supports local operations",
        headquartersDisagree: false, rejected: [],
        bases: [{
          kind: "headquarters", stationID: 60004588, stationName: "Rens VI - Moon 8",
          systemID: 30002659, systemName: "Perold", security: 0.3, permission: "owned",
          hosted: false, operatingSystemIDs: [30002659, 30000142, 30002510],
          supportPath: [], supplyStatus: null, reason: "6 resource routes",
        }],
      },
      {
        corporationID: 1000107, corporationName: "Republic Security Services",
        factionID: 500002, factionName: "Minmatar Republic", pirateFactionKey: null,
        headquartersReason: "Registered HQ supports local operations",
        headquartersDisagree: false, rejected: [],
        bases: [{
          kind: "headquarters", stationID: 60004589, stationName: "Amamake II",
          systemID: 30002510, systemName: "Amamake", security: 0.4, permission: "owned",
          hosted: false, operatingSystemIDs: [30002510, 30002053],
          supportPath: [], supplyStatus: null, reason: "2 resource routes",
        }],
      },
    ],
  });
}

function twoFactions() {
  const payload = twoCorporations();
  payload.territories = payload.territories.concat(territoryPayload().territories);
  return payload;
}

// The authoring context and document, exactly the shapes panelAuthor.test.js used.
const JITA = 30000142, AMARR = 30002187, TAMA = 30002659, PEROLD = 30000144, KEDAMA = 30045349;
const CORRIDOR = "guristas-lonetrek";
const AUTHOR_STARMAP = {
  width: 1000, height: 1000,
  systems: [
    [JITA, 100, 100, 0.9, 10000002, 20000020, "Jita"],
    [AMARR, 300, 300, 0.5, 10000043, 20000322, "Amarr"],
    [TAMA, 500, 500, 0.3, 10000033, 20000376, "Tama"],
    [PEROLD, 700, 700, -0.2, 10000002, 20000021, "Perold"],
    [KEDAMA, 520, 520, 0.3, 10000033, 20000376, "Kedama"],
  ],
  edges: [[0, 1], [1, 2], [2, 3], [2, 4]],
  regions: [[10000033, 500, 500, 2, "Black Rise"]],
  counts: { systemsOnMap: 5, jumps: 4 },
  namesLoaded: true,
};
const AUTHOR_CONTEXT = {
  available: true, message: null,
  schema: "x-eve.living-universe.authored-map.v1",
  policyRevision: 1, policyBuild: 3396210, sdeBuild: 3396210, factionIDs: "present",
  corridors: [{
    corridorID: CORRIDOR, pirateFactionKey: "guristas", pirateFactionID: 500010,
    homeRegionIDs: [10000015], lowsecRegionIDs: [10000016], empireFactionIDs: [500001],
    limits: { maxJumpsFromPirateHome: 12, maxLowsecJumpsFromEmpireHighsec: 8, maxStagingJumps: 24 },
    admitted: [TAMA, KEDAMA],
    refusedBy: { "not-lowsec:highsec": [JITA, AMARR], "not-lowsec:nullsec": [PEROLD] },
    derived: {
      systemIDs: [TAMA],
      camps: [{ systemID: TAMA, gateToSystemID: AMARR }, { systemID: TAMA, gateToSystemID: PEROLD }],
    },
  }],
  territory: {
    revision: 3,
    factions: [
      { factionID: 500001, factionName: "Caldari State", auditedSystemCount: 1 },
      { factionID: 500003, factionName: "Amarr Empire", auditedSystemCount: 1 },
    ],
    admitted: [JITA, AMARR],
    refusedBy: { "not-highsec": [TAMA, PEROLD, KEDAMA] },
    auditedBy: { 500001: [JITA], 500003: [AMARR] },
  },
  bases: {
    paintable: false,
    message: "Bases are not drawn here. Whether a station may host a base is answered by the " +
      "affiliation registry out of the game database, which this panel does not read.",
  },
};
const EMPTY_DOCUMENT = {
  schema: "x-eve.living-universe.authored-map.v1", revision: 2, build: 3396210,
  note: [], territory: [], bases: [], huntingGrounds: [], camps: [],
};

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

async function bootAtlas({
  view = territoryPayload(),
  starmap = STARMAP,
  pilotSystems = PILOT_SYSTEMS,
  fleets = FLEETS,
  traffic = TRAFFIC,
  contracts = CONTRACTS,
  art = { available: true, chrome: [] },
  preset = "territory",
  storage = createFakeStorage(),
  confirm = undefined,
  authorContext = AUTHOR_CONTEXT,
  authorDocument = EMPTY_DOCUMENT,
  save = null,
  fleetsAnswer = null,
  fitdetail = { online: true, available: false, reason: "not under test" },
  resourceSites = { online: true, available: false, error: "not under test" },
} = {}) {
  const asked = [];
  const posts = [];
  const { document, nodes, listeners } = createFakeDocument();
  const context = {
    console, Date, Math, JSON, URL, URLSearchParams,
    setTimeout: () => 0, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 1, addEventListener() {}, location: { href: "http://127.0.0.1:8099/" } },
    location: { href: "http://127.0.0.1:8099/", hash: "" },
    navigator: { userAgent: "node" },
    localStorage: storage,
    async fetch(url, init) {
      const route = String(url).split("?", 1)[0];
      asked.push(String(url));
      if (init && init.method === "POST") {
        posts.push({ route, body: JSON.parse(init.body) });
        return { ok: true, status: 200, async json() {
          return save || { saved: true, path: "server/.../startingMap.json",
            revision: posts[posts.length - 1].body.document.revision, errors: [] };
        } };
      }
      const body = route === "api/territory" ? view
        : route === "api/map" ? starmap
          : route === "api/map/traffic" ? traffic
            : route === "api/conflicts" ? { available: true, encounters: [] }
              : route === "api/pilots/systems" ? pilotSystems
                : route === "api/fleets" ? (fleetsAnswer || fleetsFor(url, fleets))
                : route === "api/fleet" ? fleetFor(url, fleets)
                  : route === "api/contracts" ? contracts
                    : route === "api/art" ? art
                      : route === "api/fitdetail" ? fitdetail
                      : route === "api/resource-sites" ? resourceSites
                      : route === "api/hiring" ? { online: true, pilots: [], packages: [] }
                        : route === "api/authored/context" ? authorContext
                          : route === "api/authored/map"
                            ? { available: true, present: true, path: "x", schema: EMPTY_DOCUMENT.schema,
                              document: authorDocument, errors: [], message: null }
                            : { available: false, nowMs: 1, dbPath: "-", namesLoaded: true, contracts: [], message: "-" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  if (confirm) context.confirm = confirm;
  context.globalThis = context;
  const app = await mountModules("main.js", context);

  const settle = async (times = 6) => {
    for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle(2);
  app.shell.selectTab("atlas");
  await settle();
  await app.atlas.pollAtlas();
  if (preset) await app.atlas.applyAtlasPreset(preset);
  await settle();

  const fire = async (nodeID, type, target) => {
    for (const handler of listeners.get(nodeID + ":" + type) || []) handler({ target });
    await settle();
  };
  const click = (nodeID, selector, dataset) => fire(nodeID, "click", {
    closest: (sel) => (sel === selector ? { dataset, disabled: false } : null),
  });
  const api = {
    app, asked, posts, nodes, listeners, settle, fire,
    el: (id) => document.getElementById(id),
    atlas: () => app.atlasView.atlas,
    // A stage with a size, and a canvas that takes every call and draws nothing,
    // for the cases about the camera rather than the picture.
    sized(width = 800, height = 600) {
      const stage = document.getElementById("atlasstage");
      stage.clientWidth = width;
      stage.clientHeight = height;
      document.getElementById("atlascanvas").getContext = () => new Proxy(
        { measureText: () => ({ width: 0 }) },
        {
          get: (target, key) => (key in target ? target[key] : () => {}),
          set: (target, key, value) => { target[key] = value; return true; },
        });
      app.atlasView.atlas.measure();
    },
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    walks: (prefix) => asked.filter((url) => url.startsWith(prefix)).length,
    layer: (key) => click("atlaslayers", "button[data-atlaslayer]", { atlaslayer: key }),
    preset: (key) => click("atlaslayers", "button[data-atlaspreset]", { atlaspreset: key }),
    scope: (value) => fire("atlaslayers", "input", { id: "atlasscope", value }),
    fill: (value) => fire("atlaslayers", "input", { id: "atlasfill", value }),
    names: (value) => fire("atlaslayers", "input", { id: "atlasnames", value }),
    toggleBase: (value) => click("atlaskey", "button[data-terrmapbase]", { terrmapbase: value }),
    async poll() { await app.atlas.pollAtlas(); await settle(); },
    // Author mode's own controls, which keep the ids and the listeners they had.
    async author() { await click("atlasbar", "button[data-atlasauthor]", {}); await app.atlas.pollAtlas(); await settle(); },
    authorInput: (id, value) => fire("authbar", "input", { id, value: String(value) }),
    authorClick: (selector, dataset = {}) => click("authbar", selector, dataset),
    sideClick: (selector, dataset = {}) => click("authside", selector, dataset),
    saveClick: (selector) => click("atlassave", selector, {}),
    pick(systemID) {
      const row = starmap.systems.find((entry) => entry[0] === systemID);
      app.atlasView.atlas.onPick(row);
    },
  };
  return api;
}

// ---------------------------------------------------------------------------
// The stage itself
// ---------------------------------------------------------------------------

test("exactly one createMapView call remains in the panel", () => {
  // The whole of this phase in one assertion: four stages became one. The
  // definition in map.js is `function createMapView(`, which this does not count.
  const dir = path.join(__dirname, "app");
  const calls = [];
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".js"))) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    for (const match of text.matchAll(/(?<!function )createMapView\(\{/g)) calls.push(file + "@" + match.index);
  }
  assert.deepStrictEqual(calls.map((entry) => entry.split("@")[0]), ["atlasView.js"], calls.join(", "));
});

test("the Atlas is a workspace of its own and the old map tabs are gone", async () => {
  const panel = await bootAtlas();
  const html = fs.readFileSync(path.join(__dirname, "panel.html"), "utf8");
  assert.ok(html.includes('data-ws="atlas"'), "the Atlas workspace is missing");
  for (const gone of ['data-tab="map"', 'data-tab="author"', 'id="tab-map"', 'id="tab-author"',
    'id="terrmap"', 'id="fitmapstage"', 'id="mapcrew"']) {
    assert.ok(!html.includes(gone), gone + " is still in the page");
  }
  // The stage wants the viewport, the way the old Map tab's did.
  assert.ok(panel.nodes.get("__body__").classList.contains("mapping"));
  panel.app.shell.selectTab("crews");
  assert.ok(!panel.nodes.get("__body__").classList.contains("mapping"));
});

test("a star opens in the inspector, named off the star map", async () => {
  const panel = await bootAtlas({ preset: "overview" });
  panel.pick(30002659);
  await panel.settle(8);
  const open = panel.app.inspector.inspectorCurrent();
  assert.strictEqual(open.type + ":" + open.id, "system:30002659");
  assert.ok(panel.html("insphead").includes("Perold"), panel.html("insphead"));
});

test("a fleet badge opens the fleet in the inspector, and lights it on the stage", async () => {
  const panel = await bootAtlas();
  panel.atlas().onOverlayPick("fleet:f-miner");
  await panel.settle(8);
  const open = panel.app.inspector.inspectorCurrent();
  assert.strictEqual(open.type + ":" + open.id, "fleet:f-miner");
  assert.strictEqual(panel.app.territoryMap.territoryMapPinnedFleet, "f-miner");
  assert.ok(panel.asked.includes("api/fleet?id=f-miner"), "the inspector did not read the fleet");
  // Opening a fleet draws its route and rings the system it is in.
  const marks = panel.atlas().marks;
  assert.deepStrictEqual(marks.route, [30000142, 30002659, 30002510]);
  assert.ok(marks.rings.some((ring) => ring.kind === "focus" && ring.systemID === 30002659), JSON.stringify(marks.rings));
  // And the inspector offers the Atlas's own actions back.
  const bar = panel.html("inspact");
  assert.ok(bar.includes("Show on Atlas") && bar.includes("Follow on Atlas"), bar);
});

test("a pilot on the Atlas rings where it is, where it is going and where it is based", async () => {
  // What the map beside the Fitting ring used to draw about the selected pilot,
  // now drawn on the Atlas for whichever pilot the inspector has open.
  const ship = {
    actorID: "a-1", pilotName: "Kaalakiota Watchman", typeName: "Retriever",
    systemID: 30002659, systemName: "Perold", destinationSystemID: 30002510,
    destinationArrived: false, homeSystemID: 30000142,
    routeSystemIDs: [30000142, 30002659, 30002510], slots: {}, emptySlots: {}, virtual: true,
  };
  const panel = await bootAtlas({ preset: "overview", fitdetail: { online: true, available: true, ship } });
  panel.app.inspector.openEntity("pilot", "a-1");
  await panel.settle(8);
  const rings = panel.atlas().marks.rings.map((ring) => ring.kind + ":" + ring.systemID);
  assert.ok(rings.includes("focus:30002659"), rings.join(" "));
  assert.ok(rings.includes("destination:30002510"), rings.join(" "));
  assert.ok(rings.includes("home:30000142"), rings.join(" "));
  assert.deepStrictEqual(panel.atlas().marks.route, [30000142, 30002659, 30002510]);
  assert.ok(panel.html("inspact").includes("Show on Atlas"));

  // Parked on its endpoint, it is going nowhere: no route and no destination ring.
  const parked = await bootAtlas({ preset: "overview",
    fitdetail: { online: true, available: true, ship: { ...ship, destinationArrived: true } } });
  parked.app.inspector.openEntity("pilot", "a-1");
  await parked.settle(8);
  assert.deepStrictEqual([...parked.atlas().marks.route], []);
  assert.ok(!parked.atlas().marks.rings.some((ring) => ring.kind === "destination"));
});

test("Follow on Atlas re-centres on the fleet each time its read lands, and stops when it is closed", async () => {
  const panel = await bootAtlas();
  const view = panel.atlas();
  panel.sized();
  view.camera = { cx: 0, cy: 0, scale: 1 };
  panel.app.inspector.openEntity("fleet", "f-miner");
  await panel.settle(8);
  panel.app.atlas.atlasFollowFleet("f-miner");
  assert.strictEqual(panel.app.atlas.atlasFollow, "f-miner");
  // Perold is at (100, 100) on this star map.
  assert.deepStrictEqual([view.camera.cx, view.camera.cy], [100, 100]);
  view.camera.cx = 0;
  await panel.app.inspector.pollInspector();
  assert.strictEqual(view.camera.cx, 100, "the camera did not follow the next read");
  panel.app.inspector.openEntity("system", "30000142");
  await panel.settle(8);
  assert.strictEqual(panel.app.atlas.atlasFollow, "", "following outlived the fleet being open");
});

test("Paint on Atlas sets the scope to the corporation and turns its claim and bases on", async () => {
  const panel = await bootAtlas({ view: twoCorporations(), preset: "overview" });
  panel.app.inspector.openEntity("corp", "1000107");
  await panel.settle(8);
  assert.ok(panel.html("inspact").includes("Paint on Atlas"), panel.html("inspact"));
  await panel.app.atlas.atlasPaintCorp("1000107");
  await panel.settle();
  assert.strictEqual(panel.app.territoryMap.territoryMapPick, "corp:1000107");
  assert.strictEqual(panel.app.territoryMap.territoryMapClaims, true);
  assert.strictEqual(panel.app.territoryMap.territoryMapBases, true);
  assert.ok(panel.html("atlaslayers").includes('value="corp:1000107" selected'));
});

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

test("every old map's look is one preset click away", async () => {
  const panel = await bootAtlas({ preset: "overview" });
  const tm = () => panel.app.territoryMap;
  const layers = panel.html("atlaslayers");
  for (const label of ["Overview", "Territory", "Traffic", "Combat", "Economy", "My crews"]) {
    assert.ok(layers.includes(">" + label + "<"), label + " is not offered");
  }
  // Overview is the Map tab: security stars, names by zoom, your pilot and crews,
  // and nothing of the claim module's at all.
  assert.strictEqual(panel.app.atlas.atlasFill, "security");
  assert.strictEqual(panel.app.atlas.atlasNames, "stock");
  assert.strictEqual(panel.atlas().labels, true);
  for (const key of ["Claims", "Bases", "Fleets", "Ships", "Heat", "Ore"]) {
    assert.strictEqual(tm()["territoryMap" + key], false, key + " is on in Overview");
  }

  // Territory is the Territory tab's map: claims, hunting grounds, bases, fleets
  // and routes, bases named, pips off.
  await panel.preset("territory");
  for (const [key, on] of Object.entries({ Claims: true, Hunts: true, Bases: true, Fleets: true,
    Routes: true, Flow: false, Ships: false })) {
    assert.strictEqual(tm()["territoryMap" + key], on, key);
  }
  assert.strictEqual(tm().territoryMapNameMode, "bases");
  assert.strictEqual(panel.atlas().labels, false);
  assert.ok(panel.html("atlaslayers").includes('data-atlaspreset="territory" class="on"'));

  // Traffic is every empire's fleets at once on the pilots fill.
  await panel.preset("traffic");
  assert.strictEqual(tm().territoryMapPick, "factions:all");
  assert.strictEqual(panel.app.atlas.atlasFill, "traffic:pilots");
  assert.strictEqual(tm().territoryMapFlow, true);

  // Combat reads the fights, which only it asks for.
  const before = panel.walks("api/conflicts");
  await panel.preset("combat");
  await panel.poll();
  assert.ok(panel.walks("api/conflicts") > before, "the fights fill did not read the fights");
  assert.strictEqual(tm().territoryMapHeat, true);
});

test("a preset the operator saves survives a reload, and the built-ins are not overwritten", async () => {
  const storage = createFakeStorage();
  const panel = await bootAtlas({ storage, preset: "territory" });
  await panel.layer("ore");
  panel.el("atlaspresetname").value = "Lowsec ore";
  await panel.fire("atlaslayers", "click", {
    closest: (sel) => (sel === "button[data-atlaspresetsave]" ? { dataset: {} } : null),
  });
  const saved = JSON.parse(storage.getItem("luMonitor.atlas.presets"));
  assert.strictEqual(saved.length, 1);
  assert.strictEqual(saved[0].name, "Lowsec ore");
  assert.strictEqual(saved[0].state.territory.ore, true);

  // A fresh mount with the same storage offers it and applies it.
  const again = await bootAtlas({ storage, preset: "overview" });
  assert.ok(again.html("atlaslayers").includes(">Lowsec ore<"));
  assert.strictEqual(again.app.territoryMap.territoryMapOre, false);
  await again.preset("user:0");
  assert.strictEqual(again.app.territoryMap.territoryMapOre, true);
  assert.strictEqual(again.app.territoryMap.territoryMapClaims, true);
  // The built-in is still what it was.
  await again.preset("territory");
  assert.strictEqual(again.app.territoryMap.territoryMapOre, false);
});

// ---------------------------------------------------------------------------
// The fleet-type filter and the remembered settings
// ---------------------------------------------------------------------------

const kindClick = (panel, kind) =>
  panel.fire("atlaslayers", "click", {
    closest: (sel) => (sel === "button[data-atlaskind]" ? { dataset: { atlaskind: kind } } : null),
  });

test("the fleet-type filter lists every kind with its glyph, and filters what the stage counts", async () => {
  const panel = await bootAtlas({ preset: "territory" });
  const tm = panel.app.territoryMap;
  const layers = panel.html("atlaslayers");
  for (const label of ["Mining", "Freight", "Patrol", "Escort", "Defence", "Pirate raid", "Gate camp",
    "Salvage", "Other"]) {
    assert.ok(layers.includes("<span>" + label + "</span>"), label + " is not offered");
  }
  assert.match(layers, /data-atlaskind="raid" aria-pressed="true"><span class="cb"><\/span><svg class="gsym fsym"/,
    "each kind wears its badge glyph, so the filter is the fleet key");
  assert.strictEqual(tm.normalizeFleet({ flightID: "s", family: "salvage" }, "#fff").kind, "salvage",
    "a salvage wing has a kind of its own");
  assert.match(panel.html("atlasbar"), /<b>3<\/b> fleets/, panel.html("atlasbar"));
  assert.match(panel.html("atlasbar"), /1 engaged/);

  await kindClick(panel, "raid");
  assert.strictEqual(tm.territoryFleetKindShown("raid"), false);
  const bar = panel.html("atlasbar");
  assert.match(bar, /<b>2<\/b> fleets/, bar);
  assert.match(bar, /none engaged/, "the only fight was the raid's");
  assert.strictEqual(tm.territoryLayerCounts().fleets, 2);
  const row = panel.html("atlaslayers").match(/data-atlaskind="raid"[^]*?<\/button>/)[0];
  assert.match(row, /aria-pressed="false"/);
  assert.match(row, /<span class="r">1<\/span>/, "a hidden kind still says how many it holds");
  assert.ok(panel.html("atlaslayers").includes('data-atlaspreset="territory" class="on"'),
    "the filter is a setting, not a change of view");
  // The hovers are fleet-derived too: Bosena's no longer lists the raid in it.
  const bosena = STARMAP.systems.find((entry) => entry[0] === 30002053);
  assert.ok(!panel.atlas().tipMarkup(bosena).includes("Guristas Production raid"), panel.atlas().tipMarkup(bosena));
  await kindClick(panel, "raid");
  assert.match(panel.html("atlasbar"), /<b>3<\/b> fleets/);
  assert.ok(panel.atlas().tipMarkup(bosena).includes("Guristas Production raid"), panel.atlas().tipMarkup(bosena));
});

test("badge marker and corner, the filter and the key's fold survive a restart, and presets leave them alone", async () => {
  const storage = createFakeStorage();
  const panel = await bootAtlas({ storage, preset: "territory" });
  await panel.fire("atlaslayers", "input", { id: "atlasicons", value: "hull" });
  await panel.fire("atlaslayers", "input", { id: "atlascorner", value: "tier" });
  await kindClick(panel, "camp");
  await panel.fire("atlaskey", "click", {
    closest: (sel) => (sel === "button[data-terrmapkeyopen]" ? { dataset: {} } : null),
  });
  const tm = panel.app.territoryMap;
  assert.strictEqual(tm.territoryMapKeyOpen, false);
  assert.ok(panel.html("atlaslayers").includes('data-atlaspreset="territory" class="on"'),
    "neither badge setting un-lights the preset");

  // Every built-in preset leaves them where they are.
  for (const key of ["overview", "traffic", "combat", "economy", "mine", "territory"]) {
    await panel.preset(key);
    assert.deepStrictEqual({ ...tm.territoryBadgeSettings() }, { icons: "hull", corner: "tier" }, key);
    assert.strictEqual(tm.territoryFleetKindShown("camp"), false, key);
    assert.strictEqual(tm.territoryMapKeyOpen, false, key);
  }
  // A saved preset does not carry them.
  panel.el("atlaspresetname").value = "Mine";
  await panel.fire("atlaslayers", "click", {
    closest: (sel) => (sel === "button[data-atlaspresetsave]" ? { dataset: {} } : null),
  });
  const saved = JSON.parse(storage.getItem("luMonitor.atlas.presets"))[0].state;
  for (const key of ["icons", "tier", "corner", "hiddenKinds", "keyOpen"]) {
    assert.ok(!(key in saved.territory) && !(key in saved), key + " was saved in a preset");
  }

  const again = await bootAtlas({ storage, preset: "overview" });
  const tm2 = again.app.territoryMap;
  assert.deepStrictEqual({ ...tm2.territoryBadgeSettings() }, { icons: "hull", corner: "tier" });
  assert.strictEqual(tm2.territoryFleetKindShown("camp"), false);
  assert.strictEqual(tm2.territoryFleetKindShown("mining"), true);
  assert.strictEqual(tm2.territoryMapKeyOpen, false);
  assert.match(again.html("atlaslayers"), /<option value="tier" selected>/);

  // An old saved preset that still carries the badge settings cannot set them.
  const old = createFakeStorage({
    "luMonitor.atlas.presets": JSON.stringify([{ name: "Old", state: { fill: "security", names: "stock",
      mine: true, territory: { fleets: true, icons: "eveui", tier: true } } }]),
  });
  const legacy = await bootAtlas({ storage: old, preset: "user:0" });
  assert.deepStrictEqual({ ...legacy.app.territoryMap.territoryBadgeSettings() }, { icons: "glyph", corner: "count" });
  assert.strictEqual(legacy.app.territoryMap.territoryMapKeyOpen, true, "the key is open on first run");
});

// ---------------------------------------------------------------------------
// A layer is a request
// ---------------------------------------------------------------------------

test("the base stage reads the map, the art, the territory and the traffic, and nothing else", async () => {
  const panel = await bootAtlas({ preset: "overview", contracts: CONTRACTS });
  const start = panel.asked.length;
  await panel.poll();
  const routes = panel.asked.slice(start).map((url) => url.split("?")[0]);
  // "You & your crews" is on in Overview, so the contracts are read; nothing else
  // is, because no layer that walks the population is on.
  assert.deepStrictEqual([...new Set(routes)].sort(),
    ["api/contracts", "api/map/traffic", "api/territory"].sort(), routes.join(" "));
  // api/map and api/art are once per page, and this was the second poll.
  assert.ok(!routes.includes("api/map") && !routes.includes("api/art"));
  await panel.layer("mine");
  const quiet = panel.asked.length;
  await panel.poll();
  assert.ok(!panel.asked.slice(quiet).some((url) => url.startsWith("api/contracts")),
    "the crews layer is off and its route was still read");
});

test("disabling the pips drops the population walk from the next poll", async () => {
  const panel = await bootAtlas();
  assert.strictEqual(panel.walks("api/pilots/systems"), 0, "a switched-off overlay walked the population");

  await panel.layer("ships");
  assert.strictEqual(panel.app.territoryMap.territoryMapShips, true);
  const on = panel.walks("api/pilots/systems");
  assert.ok(on > 0, "turning the pips on did not ask for them");
  // The whole matched set, never the capped list: /api/pilots is a screenful.
  assert.ok(panel.asked.filter((url) => url.startsWith("api/pilots")).every((url) =>
    url.startsWith("api/pilots/systems?")), "the pips read the capped pilot list");
  assert.ok(panel.asked.some((url) => url.includes("corp=Guristas%20Production")));
  await panel.poll();
  assert.ok(panel.walks("api/pilots/systems") > on, "the poll did not walk for the pips");

  await panel.layer("ships");
  const off = panel.walks("api/pilots/systems");
  await panel.poll();
  assert.strictEqual(panel.walks("api/pilots/systems"), off, "the next poll still walked for the pips");
});

test("disabling the ship-activity fill drops its walk from the next poll", async () => {
  const panel = await bootAtlas();
  await panel.fill("ships");
  assert.strictEqual(panel.app.territoryMap.territoryMapFill, "ships");
  const on = panel.walks("api/pilots/systems");
  assert.ok(on > 0, "the ship fill did not ask for the walk");
  await panel.poll();
  assert.ok(panel.walks("api/pilots/systems") > on);

  await panel.fill("security");
  const off = panel.walks("api/pilots/systems");
  await panel.poll();
  assert.strictEqual(panel.walks("api/pilots/systems"), off, "the next poll still walked for the fill");
});

test("the live role fills ask for their own counts, and the security fill asks for none", async () => {
  const panel = await bootAtlas();
  await panel.layer("fleets");
  await panel.fill("role:miner");
  assert.strictEqual(panel.app.territoryMap.territoryMapColour, "miner");
  assert.ok(panel.asked.includes("api/pilots/systems?role=miner"));
  await panel.fill("role:hauler");
  assert.ok(panel.asked.includes("api/pilots/systems?role=hauler"));
  await panel.fill("role:pilots");
  assert.ok(panel.asked.includes("api/pilots/systems?all=1"));
  await panel.fill("security");
  const reads = panel.walks("api/pilots/systems");
  await panel.poll();
  assert.strictEqual(panel.walks("api/pilots/systems"), reads);
});

test("turning the fleets off stops the fleet walk, and flow turns it back on alone", async () => {
  const panel = await bootAtlas();
  assert.ok(panel.asked.includes("api/fleets?corp=Guristas%20Production"), panel.asked.join(" "));
  await panel.layer("fleets");
  const before = panel.walks("api/fleets?corp");
  await panel.poll();
  assert.strictEqual(panel.walks("api/fleets?corp"), before, "a switched-off overlay still walked");
  assert.ok(!panel.html("atlaskey").includes("Mining expedition"), "the key kept a vocabulary that is not on screen");
  assert.ok(panel.html("atlasbar").includes("no population walk"), panel.html("atlasbar"));

  await panel.layer("flow");
  assert.ok(panel.walks("api/fleets?corp") > before, "flow did not ask for the fleets");
  // Flow's weight is read off the line's hover, not taught in the key.
  assert.ok(!panel.html("atlaskey").includes("Gate weight"));
});

// ---------------------------------------------------------------------------
// The layer panel, the bar and the key
// ---------------------------------------------------------------------------

test("the scope offers factions as well as corporations, and says how big each is", async () => {
  const panel = await bootAtlas({ view: twoCorporations() });
  const layers = panel.html("atlaslayers");
  assert.ok(layers.includes("Six Kin Development"));
  assert.ok(layers.includes("Republic Security Services"));
  assert.ok(layers.includes("Minmatar Republic (2 corporations)"));
  assert.ok(layers.includes("No selection (security bands only)"));
  // Opened on a corporation rather than on nothing: a claim layer whose point has
  // to be discovered is one nobody discovers.
  assert.strictEqual(panel.app.territoryMap.territoryMapPick, "corp:1000059");
  // Each row counts what it would draw.
  assert.match(layers, /data-atlaslayer="bases" aria-pressed="true">[^]*?<span class="r">1<\/span>/);
});

test("a faction draws one boundary, and the key leaves the outline to the picture", async () => {
  const panel = await bootAtlas({ view: twoCorporations() });
  await panel.scope("faction:500002");
  assert.strictEqual(panel.app.territoryMap.territoryMapPick, "faction:500002");
  const key = panel.html("atlaskey");
  assert.ok(!key.includes("Faction territory") && !key.includes("Neck:"), key);
  assert.ok(key.includes("Show bases"), "the base switches went with the claim rows");
});

test("all factions draws every empire at once, with neither a factions list nor a border count", async () => {
  const panel = await bootAtlas({ view: twoFactions() });
  assert.ok(panel.html("atlaslayers").includes("All factions (2 empires)"));
  await panel.scope("factions:all");
  assert.strictEqual(panel.app.territoryMap.territoryMapPick, "factions:all");
  const key = panel.html("atlaskey");
  assert.ok(!key.includes('<div class="lh">Factions</div>'), key);
  assert.ok(!key.includes("Six Kin Development"));
  const bar = panel.html("atlasbar");
  assert.ok(!bar.includes("faction borders") && !bar.includes(" corporations"), bar);
  // Every empire's fleets are one walk; the pips would be one per corporation.
  assert.ok(panel.asked.includes("api/fleets?all=1"));
});

test("the strip bands the fleets by security, and the key carries no fleet legend", async () => {
  const panel = await bootAtlas();
  const bar = panel.html("atlasbar");
  assert.match(bar, /<b>\d+<\/b> fleets? &middot; <b>\d+<\/b> high &middot; <b>\d+<\/b> low &middot; <b>\d+<\/b> null/, bar);
  assert.ok(!bar.includes("under way") && !bar.includes("in lowsec"), bar);
  assert.ok(bar.includes("systems with pilots") && !bar.includes("systems occupied"), bar);
  assert.ok(bar.includes("snapshot"), "the traffic snapshot's age is not on the bar");
  const key = panel.html("atlaskey");
  for (const label of ["Mining expedition", "Freight convoy", "Red ring: engaged",
    "Remaining, gate by gate", "Flown so far"]) {
    assert.ok(!key.includes(label), "the key kept the fleet legend's " + label);
  }
});

test("the strip's bands add up to the fleets, on the panel's security thresholds", async () => {
  const panel = await bootAtlas();
  const bar = panel.html("atlasbar");
  const [, fleets, high, low, nul] = bar.match(
    /<b>(\d+)<\/b> fleets? &middot; <b>(\d+)<\/b> high &middot; <b>(\d+)<\/b> low &middot; <b>(\d+)<\/b> null/);
  assert.strictEqual(Number(high) + Number(low) + Number(nul), Number(fleets));
  assert.strictEqual(Number(fleets), panel.app.territoryMap.territoryLayerCounts().fleets);
});

test("the key carries no exact-positions footer, for fleets or for pips", async () => {
  const panel = await bootAtlas();
  const quiet = (html) => !html.includes("exact current positions") &&
    !html.includes("Nothing here is visible to any NPC");
  assert.ok(quiet(panel.html("atlaskey")), panel.html("atlaskey"));
  await panel.layer("ships");
  assert.ok(quiet(panel.html("atlaskey")), "the pips brought the footer back");
});

test("a virtual position is counted apart from a real hull", async () => {
  const panel = await bootAtlas();
  await panel.layer("ships");
  const key = panel.html("atlaskey");
  // Four undocked, one materialized. Only that one is on a grid.
  assert.ok(/Materialized hulls<\/dt><dd>1</.test(key), key);
  assert.ok(/Virtual positions<\/dt><dd>3</.test(key));
  assert.ok(/Docked<\/dt><dd class="muted">5</.test(key));
  assert.ok(/Systems occupied<\/dt><dd>2</.test(key));
});

test("a fleet read the server cannot answer is reported, not drawn as nobody", async () => {
  const panel = await bootAtlas({
    fleetsAnswer: { ok: true, available: false, reason: "This server's runtime does not list its flights." },
  });
  const key = panel.html("atlaskey");
  assert.ok(key.includes("1 of 1 corporations could not be read"), key);
  assert.ok(key.includes("does not list its flights"));
});

test("the activity fill is keyed on the stage and the claim stays under it", async () => {
  const panel = await bootAtlas();
  await panel.fill("activity");
  assert.strictEqual(panel.app.territoryMap.territoryMapFill, "activity");
  panel.atlas().camera = { cx: 200, cy: 200, scale: 0.95 };
  panel.atlas().renderKey();
  assert.ok(panel.html("atlaskey").includes("nothing recorded"), panel.html("atlaskey"));
  assert.ok(panel.html("atlaskey").includes("Headquarters"), "the bases went with the fill");
  // One panel: the stage's fill rows and the claim layers' rows share it.
  assert.ok(!panel.html("atlaskey").includes("Legal operating area"), "the claim rows are cut");
});

test("base function toggles survive polling and a change of scope", async () => {
  const panel = await bootAtlas({ view: twoCorporations() });
  await panel.toggleBase("mining");
  assert.ok(panel.html("atlaskey").includes('data-terrmapbase="mining" aria-pressed="false"'));
  await panel.scope("faction:500002");
  await panel.poll();
  assert.ok(panel.html("atlaskey").includes('data-terrmapbase="mining" aria-pressed="false"'));
  await panel.toggleBase("mining");
  assert.ok(panel.html("atlaskey").includes('data-terrmapbase="mining" aria-pressed="true"'));
});

test("every base function gets its own icon, not just its own colour", async () => {
  const panel = await bootAtlas({ view: twoCorporations() });
  const legend = panel.html("atlaskey");
  const drawings = new Set();
  for (const button of legend.split('data-terrmapbase="').slice(1)) {
    const svg = button.slice(button.indexOf("<svg"), button.indexOf("</svg>"));
    drawings.add(svg.replace(/#[0-9a-f]{6}/g, "").replace(/^[^]*?\/>/, ""));
  }
  assert.strictEqual(drawings.size, 7, "two base functions share a drawing");
});

test("a pirate's hunting ground is drawn but not taught in the key", async () => {
  const payload = territoryPayload();
  payload.territories[0].pirateTerritory = {
    corridorID: "guristas-lonetrek", homeRegionIDs: [10000030],
    claimedSystemIDs: [30002053], huntingSystemIDs: [30002659, 30002510],
  };
  const panel = await bootAtlas({ view: payload });
  assert.strictEqual(panel.app.territoryMap.territoryMapHunts, true);
  const key = panel.html("atlaskey");
  assert.ok(!key.includes("Hunting ground") && !key.includes("Dashed:"), key);
});

test("a world with no territories gives the claim layers nothing to draw and says so", async () => {
  const panel = await bootAtlas({ view: territoryPayload({ territories: [] }) });
  assert.strictEqual(panel.app.territoryMap.territoryMapPick, "none");
  assert.ok(panel.html("atlasbar").includes("Pick a corporation to draw its claim"), panel.html("atlasbar"));
  assert.strictEqual(panel.walks("api/pilots/systems"), 0, "an empty selection still walked the population");
});

test("your crews are ringed where they are, and the layer takes them away", async () => {
  const panel = await bootAtlas({ preset: "overview" });
  assert.ok(panel.atlas().marks.rings.some((ring) => ring.kind === "crew" && ring.systemID === 30002510),
    JSON.stringify(panel.atlas().marks.rings));
  assert.strictEqual(panel.atlas().ownPilot, true);
  await panel.layer("mine");
  assert.ok(!panel.atlas().marks.rings.some((ring) => ring.kind === "crew"));
  assert.strictEqual(panel.atlas().ownPilot, false, "the pilot ring outlived the layer");
});

// ---------------------------------------------------------------------------
// The claim card's facts, in the corporation's Territory tab
// ---------------------------------------------------------------------------

test("a hosted base, a planned link and a disagreeing registered HQ are all named", async () => {
  const panel = await bootAtlas();
  panel.app.inspector.openEntity("corp", "1000001", "territory");
  await panel.settle(8);
  const body = panel.html("inspbody");
  assert.ok(body.includes("hosted"), body);
  assert.ok(body.includes("Standing agreement with the station owner"));
  assert.ok(body.includes("Caldari Navy"), "the host corporation was not named");
  assert.ok(body.includes("planned link"));
  assert.ok(body.includes("Registered HQ and operational HQ disagree"));
  assert.ok(body.includes("Jita IV - Moon 4 - Caldari Navy Assembly Plant"));
  assert.ok(body.includes("scores higher"), "the runtime's own reason for the choice");
  assert.ok(body.includes("refuses every system at 0.45 and above"));
  assert.ok(/<dt>Territory<\/dt><dd>2 systems<\/dd>/.test(body), body);
  assert.ok(/<dt>Rejected stations<\/dt><dd>1<\/dd>/.test(body));
  assert.match(body, /data-ent="base:60003762-1000001"/, "a base is a link keyed by station and corporation");
  assert.ok(!body.includes("undefined") && !body.includes("NaN"));
});

test("a pirate holds its nullsec home and only hunts the lowsec it flies", async () => {
  const payload = territoryPayload();
  payload.territories[0].pirateTerritory = {
    corridorID: "guristas-lonetrek", homeRegionIDs: [10000030],
    claimedSystemIDs: [30002053], huntingSystemIDs: [30002659, 30002510],
  };
  const panel = await bootAtlas({ view: payload });
  panel.app.inspector.openEntity("corp", "1000001", "territory");
  await panel.settle(8);
  const body = panel.html("inspbody");
  assert.ok(body.includes("<b>Holds 1 system</b> of its nullsec home region"), body);
  assert.ok(body.includes("hunts over 3 systems of somebody"), body);
  assert.ok(/<dt>Territory<\/dt><dd>1 system<\/dd>/.test(body), body);
});

test("a sister corporation's station is not drawn as the exception", async () => {
  const panel = await bootAtlas({
    view: territoryPayload({
      territories: [{
        corporationID: 1000001, corporationName: "Republic Mining",
        factionID: 500002, factionName: "Minmatar Republic", pirateFactionKey: null, specialty: "mining",
        headquartersReason: "Local resource access", headquartersDisagree: false, rejected: [],
        bases: [{
          kind: "headquarters", stationID: 60003761, stationName: "Perold V - Moon 1",
          systemID: 30002659, systemName: "Perold", security: 0.3,
          permission: "explicit-allied-hosting", hosted: true, hostedOutsideFaction: false,
          hostCorporationName: "Brutor Tribe", hostingReason: "Same-faction station access",
          operatingSystemIDs: [30002659], supportPath: [], supplyStatus: null, reason: "4 resource routes",
        }],
      }],
    }),
  });
  panel.app.inspector.openEntity("corp", "1000001", "territory");
  await panel.settle(8);
  const body = panel.html("inspbody");
  assert.ok(body.includes("faction station"), body);
  assert.ok(!body.includes('class="warnv">hosted'), "a sister's station was drawn as an exception");
  assert.ok(body.includes("Brutor Tribe"));
});

// ---------------------------------------------------------------------------
// The key, the tiers and the old servers (the Map tab's cases)
// ---------------------------------------------------------------------------

test("the camps fill is offered, keyed and painted from the fourth band", async () => {
  const panel = await bootAtlas({ preset: "overview" });
  const layers = panel.html("atlaslayers");
  assert.ok(layers.includes('value="traffic:camps"'), "the fill offers it");
  assert.ok(layers.includes("Gate camps"));
  await panel.fill("traffic:camps");
  panel.atlas().camera = { cx: 200, cy: 200, scale: 0.95 };
  panel.atlas().renderKey();
  const key = panel.html("atlaskey");
  for (const band of ["no camp", "1 camp", "2 camps", "3-4 camps", "5+ camps"]) {
    assert.ok(key.includes(band), `the key names the ${band} band`);
  }
});

test("the key follows the zoom instead of listing the whole vocabulary", async () => {
  const panel = await bootAtlas({ preset: "overview" });
  const view = panel.atlas();
  view.camera = { cx: 200, cy: 200, scale: 0.06 };
  view.renderKey();
  const cluster = panel.html("atlaskey");
  assert.ok(cluster.includes("Cluster"), "the cluster tier names itself");
  assert.ok(cluster.includes("security spine"));
  assert.ok(!cluster.includes("highsec"), "the star ramp is named at a zoom that draws no stars");

  view.camera = { cx: 200, cy: 200, scale: 0.95 };
  view.renderKey();
  const system = panel.html("atlaskey");
  assert.ok(system.includes("System") && system.includes("highsec"));
  assert.ok(!system.includes("security spine"));
  // Your pilot is named at every tier while the layer that draws it is on.
  for (const markup of [cluster, system]) assert.ok(markup.includes("your pilot"));
  // Your crews are named where they are ringed.
  assert.ok(system.includes("your crews"), system);
});

test("a server too old to send camps leaves the band empty rather than broken", async () => {
  const old = JSON.parse(JSON.stringify(TRAFFIC));
  old.traffic = { 30002659: [9, 1, 7], 30000142: [11, 2, 0] };
  const panel = await bootAtlas({ preset: "overview", traffic: old });
  const tip = panel.app.map.mapTrafficTipMarkup(STARMAP.systems[0]);
  assert.ok(tip.includes("9 pilots"), tip);
  assert.ok(!tip.includes("undefined") && !tip.includes("camp"), tip);
});

test("the claim hover appends who is passing through, from the traffic snapshot", async () => {
  const panel = await bootAtlas();
  const tip = panel.atlas().tipMarkup(STARMAP.systems[0]);
  assert.ok(tip.includes("Guristas Production"), "the claim half is missing: " + tip);
  assert.ok(tip.includes("9 pilots") && tip.includes("2 camps"), "the traffic half is missing: " + tip);
});

// ---------------------------------------------------------------------------
// Author mode (the Author tab's cases)
// ---------------------------------------------------------------------------

async function bootAuthor(options = {}) {
  const panel = await bootAtlas({ starmap: AUTHOR_STARMAP, preset: "overview", ...options });
  await panel.author();
  panel.grounds = () => {
    const row = (panel.app.author.authoredDocument().huntingGrounds || [])
      .find((entry) => entry.corridorID === CORRIDOR);
    return row ? row.systemIDs : [];
  };
  panel.camps = () => panel.app.author.authoredDocument().camps;
  panel.claims = (factionID) => {
    const row = (panel.app.author.authoredDocument().territory || [])
      .find((entry) => entry.factionID === factionID);
    return row ? row.systems : [];
  };
  panel.choose = async (layer, target) => {
    await panel.authorInput("authlayer", layer);
    if (target !== undefined) {
      await panel.authorInput(layer === "territory" ? "authfaction" : "authcorridor", target);
    }
  };
  return panel;
}

test("Author mode swaps the panel for its tools, frames the stage and shows the save bar", async () => {
  const panel = await bootAuthor();
  assert.strictEqual(panel.app.atlas.atlasMode, "author");
  assert.strictEqual(panel.nodes.get("atlaslayers").hidden, true, "the layer panel is still up");
  assert.strictEqual(panel.nodes.get("atlasauthor").hidden, false, "the authoring tools are not up");
  assert.strictEqual(panel.nodes.get("atlassave").hidden, false, "the save bar is not up");
  assert.ok(panel.nodes.get("atlas").classList.contains("authoring"), "no dashed frame");
  const bar = panel.html("authbar");
  assert.ok(bar.includes('value="' + CORRIDOR + '"'), "the corridor dropdown is populated");
  assert.ok(bar.includes("Faction territory") && bar.includes("Pirate hunting grounds") && bar.includes("Gate camps"));
  assert.ok(!bar.includes("Bases</option>"), "bases is offered, and nothing here could refuse a pick on it");
  assert.ok(bar.includes("0 systems of 2 legal"));
  assert.ok(bar.includes("ResetNPCWorld"), "the mode does not say when its edits apply");
  assert.ok(panel.html("authside").includes("affiliation registry"));
  const save = panel.html("atlassave");
  assert.ok(save.includes("No unsaved edits") && save.includes("Exit authoring"), save);
  // The claim layers stop reading while the brush is out: a layer nobody can see
  // costs no request.
  const walks = panel.walks("api/fleets") + panel.walks("api/pilots/systems") + panel.walks("api/territory");
  await panel.poll();
  assert.strictEqual(panel.walks("api/fleets") + panel.walks("api/pilots/systems") + panel.walks("api/territory"), walks);
});

test("painting a legal system puts it in the document; an illegal one is refused", async () => {
  const panel = await bootAuthor();
  panel.pick(TAMA);
  assert.deepEqual(panel.grounds(), [TAMA]);
  assert.ok(panel.html("authside").includes("Tama added to " + CORRIDOR));
  assert.ok(panel.html("atlassave").includes("Unsaved edits"));
  panel.pick(JITA);
  assert.deepEqual(panel.grounds(), [TAMA], "highsec never reaches the document");
  assert.ok(panel.html("authside").includes("Jita cannot be drawn"));
  panel.pick(PEROLD);
  assert.ok(panel.html("authside").includes("nullsec"));
  panel.pick(TAMA);
  assert.deepEqual(panel.grounds(), []);
});

test("fill spreads along gates and stops at the first system it may not draw", async () => {
  const panel = await bootAuthor();
  await panel.authorClick("button[data-authtool]", { authtool: "fill" });
  panel.pick(TAMA);
  assert.deepEqual(panel.grounds(), [TAMA, KEDAMA]);
  assert.ok(panel.html("authside").includes("2 systems added"));
});

test("a lasso catches every legal star inside the loop and counts the rest as refused", async () => {
  const panel = await bootAuthor();
  const view = panel.atlas();
  view.camera = { cx: 500, cy: 500, scale: 1 };
  view.onLasso([{ x: -40, y: -40 }, { x: 60, y: -40 }, { x: 60, y: 60 }, { x: -40, y: 60 }]);
  assert.deepEqual(panel.grounds(), [TAMA, KEDAMA]);
  view.onLasso([{ x: -600, y: -600 }, { x: 600, y: -600 }, { x: 600, y: 600 }, { x: -600, y: 600 }]);
  assert.ok(panel.html("authside").includes("3 refused by the filters"));
});

test("a camp is a directed gate, and both directions are offered", async () => {
  const panel = await bootAuthor();
  panel.pick(TAMA);
  panel.pick(KEDAMA);
  await panel.authorInput("authlayer", "camps");
  panel.atlas().setPinned(2);
  panel.app.author.renderAuthor();
  const side = panel.html("authside");
  assert.ok(side.includes("Gates out of Tama") && side.includes("Camp far side"));
  await panel.sideClick("button[data-authcamp]", { authcamp: TAMA + ":" + KEDAMA });
  await panel.sideClick("button[data-authcamp]", { authcamp: KEDAMA + ":" + TAMA });
  assert.deepEqual(panel.camps().map((camp) => [camp.systemID, camp.gateToSystemID]), [[TAMA, KEDAMA], [KEDAMA, TAMA]]);
});

test("a claim carries the region beside the system, and one system is one faction's", async () => {
  const panel = await bootAuthor();
  await panel.choose("territory", 500001);
  panel.pick(JITA);
  assert.deepEqual(panel.claims(500001), [{ systemID: JITA, regionID: 10000002 }]);
  panel.pick(TAMA);
  assert.ok(panel.html("authside").includes("Tama cannot be drawn"));
  await panel.choose("territory", 500003);
  panel.pick(JITA);
  assert.deepEqual(panel.claims(500003), []);
  assert.ok(panel.html("authside").includes("already claimed for faction 500001"));
});

test("seeding draws what the corridor works today, and one undo takes it back", async () => {
  const panel = await bootAuthor();
  await panel.authorClick("button[data-authseed]");
  assert.deepEqual(panel.grounds(), [TAMA]);
  assert.ok(panel.html("authside").includes("Seeded 1 system from the current universe"));
  panel.pick(KEDAMA);
  await panel.authorClick("button[data-authundo]");
  await panel.authorClick("button[data-authundo]");
  assert.deepEqual(panel.grounds(), []);
});

test("Save posts the same body the Author tab posted, and bumps the revision once", async () => {
  const panel = await bootAuthor();
  panel.pick(TAMA);
  await panel.saveClick("button[data-authsave]");
  await panel.settle(4);
  assert.equal(panel.posts.length, 1);
  assert.equal(panel.posts[0].route, "api/authored/map");
  assert.deepStrictEqual(Object.keys(panel.posts[0].body), ["document"], "the body is { document } and nothing else");
  const sent = panel.posts[0].body.document;
  assert.equal(sent.revision, 3, "one past what was on disk");
  assert.deepEqual(sent.huntingGrounds, [{ corridorID: CORRIDOR, systemIDs: [TAMA] }]);
  assert.deepEqual(sent.territory, []);
  assert.deepEqual(sent.bases, []);
  assert.equal(panel.app.author.authorDirty(), false);
  assert.ok(panel.html("atlassave").includes(">Saved<"), panel.html("atlassave"));
});

test("a refused save keeps its revision and says what the server refused", async () => {
  const panel = await bootAuthor({ save: { saved: false, errors: ["camps[0]: unknown corridorID nope"], path: "x" } });
  panel.pick(TAMA);
  await panel.app.author.saveAuthored();
  assert.equal(panel.app.author.authoredDocument().revision, 2);
  assert.ok(panel.html("authside").includes("unknown corridorID nope"));
  assert.equal(panel.app.author.authorDirty(), true);
});

test("leaving Author mode with unsaved edits asks first, and refuses when it cannot ask", async () => {
  // No confirm at all, which is the page under test: leaving would throw the work
  // away, so it does not leave.
  const blind = await bootAuthor();
  blind.pick(TAMA);
  await blind.saveClick("button[data-atlasexit]");
  assert.strictEqual(blind.app.atlas.atlasMode, "author", "the edits were thrown away without asking");
  assert.deepEqual(blind.grounds(), [TAMA]);
  assert.ok(blind.html("atlasalerts").includes("Still authoring"), blind.html("atlasalerts"));

  // Asked, and told no.
  const asked = [];
  const no = await bootAuthor({ confirm: (text) => { asked.push(text); return false; } });
  no.pick(TAMA);
  await no.saveClick("button[data-atlasexit]");
  assert.strictEqual(asked.length, 1, "it did not ask");
  assert.ok(asked[0].includes("unsaved edits"));
  assert.strictEqual(no.app.atlas.atlasMode, "author");

  // Asked, and told yes: the document goes back to the copy on disk.
  const yes = await bootAuthor({ confirm: () => true });
  yes.pick(TAMA);
  await yes.saveClick("button[data-atlasexit]");
  assert.strictEqual(yes.app.atlas.atlasMode, "layers");
  assert.deepEqual(yes.grounds(), [], "the discarded edits survived");
  assert.equal(yes.app.author.authorDirty(), false);
  assert.strictEqual(yes.nodes.get("atlaslayers").hidden, false);
  assert.ok(!yes.nodes.get("atlas").classList.contains("authoring"));

  // With nothing unsaved there is nothing to ask about.
  const clean = await bootAuthor({ confirm: () => { throw new Error("asked about nothing"); } });
  await clean.saveClick("button[data-atlasexit]");
  assert.strictEqual(clean.app.atlas.atlasMode, "layers");
});

test("the camera is fitted once the star map lands, in Author mode too", async () => {
  const panel = await bootAtlas({ starmap: AUTHOR_STARMAP, preset: "overview" });
  panel.sized();
  panel.atlas().camera = null;
  await panel.author();
  const view = panel.atlas();
  assert.ok(view.camera, "a render that had the star map left no camera behind");
  assert.deepEqual({ cx: view.camera.cx, cy: view.camera.cy }, { cx: 500, cy: 500 });
  assert.ok(Math.abs(view.camera.scale - 0.548) < 0.001, "and scaled to fit the whole of it");
});

test("no map.json or an old one means Author mode says so", async () => {
  const missing = await bootAuthor({
    authorContext: { available: false, message: "map.json is missing. Build it with: node build_map.js map.json", corridors: [] },
  });
  assert.ok(missing.html("authalerts").includes("build_map.js"));
  const old = await bootAuthor({ authorContext: { ...AUTHOR_CONTEXT, factionIDs: "absent" } });
  assert.ok(old.html("authalerts").includes("predates the faction column"));
});

// ---------------------------------------------------------------------------
// The tiers, run against a recording context (the Map tab's zoom cases)
// ---------------------------------------------------------------------------

const ZOOM_STARMAP = {
  width: 10000, height: 10000,
  systems: [
    [30000142, 1900, 1900, 0.9, 10000002, 20000020, "Jita", 0],
    [30000144, 2100, 2100, 0.8, 10000002, 20000020, "Perold", 0],
    [30002187, 7900, 1900, 0.5, 10000043, 20000322, "Amarr", 0],
    [30002188, 8100, 2100, 0.2, 10000043, 20000322, "Ashab", 0],
    [30002659, 1900, 7900, 0.3, 10000033, 20000376, "Tama", 0],
    [30002660, 2100, 8100, 0.1, 10000033, 20000376, "Nourvukaiken", 0],
    [30002700, 7900, 7900, -0.2, 10000030, 20000400, "Rens", 0],
    [30002701, 8100, 8100, -0.4, 10000030, 20000400, "Hek", 0],
  ],
  edges: [[0, 1], [2, 3], [4, 5], [6, 7], [1, 2], [1, 4], [3, 7]],
  regions: [
    [10000002, 2000, 2000, 2, "The Forge", 2, 0, 0],
    [10000043, 8000, 2000, 2, "Domain", 1, 1, 0],
    [10000033, 2000, 8000, 2, "The Citadel", 0, 2, 0],
    [10000030, 8000, 8000, 2, "Heimatar", 0, 0, 2],
  ],
  constellations: [
    [20000020, 2000, 2000, 2, 0], [20000322, 8000, 2000, 2, 1],
    [20000376, 2000, 8000, 2, 2], [20000400, 8000, 8000, 2, 3],
  ],
  regionLinks: [[0, 1, 1], [0, 2, 1], [1, 3, 1]],
  constellationLinks: [[0, 1], [0, 2], [1, 3]],
  counts: { systemsOnMap: 8, jumps: 7 },
  namesLoaded: true,
};
const ZOOM_TERRITORY = {
  available: true, nowMs: NOW,
  territories: [
    { corporationID: 1000035, corporationName: "Caldari Navy", factionID: 500001, factionName: "Caldari State",
      bases: [{ kind: "headquarters", systemID: 30000142, operatingSystemIDs: [30000142, 30000144] }] },
    { corporationID: 1000080, corporationName: "Ministry of War", factionID: 500003, factionName: "Amarr Empire",
      bases: [{ kind: "headquarters", systemID: 30002187, operatingSystemIDs: [30002187, 30002188] }] },
  ],
};

function recordingContext(log) {
  const record = (name) => (...args) => { log.calls.push({ name, args, alpha: context.globalAlpha }); };
  const STYLE = ["globalAlpha", "lineWidth", "font", "textAlign", "textBaseline", "lineJoin", "lineCap",
    "fillStyle", "strokeStyle"];
  const stack = [];
  const context = {
    globalAlpha: 1, lineWidth: 1, font: "", textAlign: "", textBaseline: "", lineJoin: "", lineCap: "",
    setTransform: record("setTransform"), clearRect: record("clearRect"),
    beginPath: record("beginPath"), closePath: record("closePath"),
    moveTo: record("moveTo"), lineTo: record("lineTo"), arc: record("arc"), arcTo: record("arcTo"),
    rect: record("rect"), fill: record("fill"), stroke: record("stroke"), fillRect: record("fillRect"),
    setLineDash: record("setLineDash"), fillText: record("fillText"), strokeText: record("strokeText"),
    measureText: (text) => ({ width: String(text).length * 6 }),
    save() { stack.push(STYLE.map((key) => context[key])); },
    restore() { const held = stack.pop(); if (held) STYLE.forEach((key, at) => { context[key] = held[at]; }); },
  };
  for (const key of ["fillStyle", "strokeStyle"]) {
    let held = "";
    Object.defineProperty(context, key, {
      get: () => held,
      set: (value) => { held = value; log.colours.add(String(value).toLowerCase()); },
    });
  }
  return context;
}

async function bootZoom({ territory = ZOOM_TERRITORY } = {}) {
  const log = { calls: [], colours: new Set() };
  const { document, nodes, listeners } = createFakeDocument();
  const plain = document.getElementById.bind(document);
  document.getElementById = (id) => {
    const node = plain(id);
    if (node.clientWidth === undefined) {
      node.clientWidth = 1200;
      node.clientHeight = 700;
      const context = recordingContext(log);
      node.getContext = () => context;
      node.setPointerCapture = () => {};
      node.releasePointerCapture = () => {};
      node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1200, height: 700 });
    }
    return node;
  };
  const context = {
    console, Date: class extends Date { static now() { return NOW; } },
    Math, JSON, URL, URLSearchParams, setImmediate,
    performance: (() => { let at = NOW; return { now: () => (at += 250) }; })(),
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: (fn) => { setImmediate(fn); return 1; },
    cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 2, addEventListener() {}, location: { href: "http://x/" } },
    location: { href: "http://x/" },
    navigator: { userAgent: "node" },
    async fetch(url) {
      const route = String(url).split("?", 1)[0];
      const body = route === "api/map" ? ZOOM_STARMAP
        : route === "api/map/traffic" ? { nowMs: NOW, available: true, ageMs: 4000, systemsWithTraffic: 1,
          traffic: { 30000142: [11, 2, 0, 0] } }
          : route === "api/territory" ? territory
            : { available: false, nowMs: NOW, namesLoaded: true, message: "-", contracts: [] };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);
  const settle = async (times = 8) => { for (let i = 0; i < times; i += 1) await new Promise((r) => setImmediate(r)); };
  await settle(2);
  app.shell.selectTab("atlas");
  await settle();
  await app.atlas.pollAtlas();
  await settle();
  const view = app.atlasView.atlas;
  return {
    app, view, log,
    html: (id) => nodes.get(id).innerHTML,
    names: () => log.calls.map((call) => call.name),
    async at(scale, cx = 5000, cy = 5000) {
      view.camera = { cx, cy, scale };
      log.calls.length = 0;
      log.colours.clear();
      view.draw();
      await settle();
      return log;
    },
    async pointer(type, x, y) {
      for (const handler of listeners.get("atlascanvas:" + type) || []) handler({ clientX: x, clientY: y, pointerId: 1 });
      await settle();
    },
    async fly(key) { view.toTier(key); await settle(12); },
    texts: () => log.calls.filter((call) => call.name === "fillText").map((call) => String(call.args[0])),
    where: () => { const node = nodes.get("atlasbar .where"); return node ? String(node.textContent) : ""; },
  };
}

test("each tier actually paints, and paints its own subject", async () => {
  const map = await bootZoom();
  await map.at(0.062);
  let printed = map.texts();
  assert.ok(printed.includes("The Forge"), "the cluster tier names its regions");
  assert.ok(!printed.includes("Jita"), "and names no stars, because it draws none");
  assert.ok(map.names().includes("arcTo"), "the tiles are rounded boxes, so they are drawn");

  await map.at(0.95, 2000, 2000);
  printed = map.texts();
  assert.ok(printed.includes("Jita"), "the system tier names its stars");
  assert.ok(!map.names().includes("arcTo"), "and draws no tile");
  assert.ok(printed.includes("The Forge"), "the region stays as a watermark under them");
});

test("nothing disappears at a boundary -- both pictures are drawn through it", async () => {
  const map = await bootZoom();
  const log = await map.at(0.15, 2000, 2000);
  assert.ok(map.texts().includes("The Forge"));
  assert.ok(log.calls.some((call) => call.name === "arcTo" && call.alpha > 0 && call.alpha < 1));
  // The stars are squares at this size, so the star half of the handover is a
  // fillRect at part strength. It used to be read off the constellation bubbles'
  // arcs, which are gone.
  assert.ok(log.calls.some((call) => (call.name === "arc" || call.name === "fillRect") &&
    call.alpha > 0 && call.alpha < 1));
  const alpha = map.view.alpha;
  assert.ok(alpha.tiles > 0 && alpha.tiles < 1 && alpha.stars > 0 && alpha.stars < 1);
});

test("the cluster never hands over to nothing, at any scale in the range", async () => {
  const map = await bootZoom();
  for (let scale = 0.052; scale <= 2.5; scale *= 1.04) {
    await map.at(scale, 2000, 2000);
    const alpha = map.view.alpha;
    assert.ok(alpha.tiles + alpha.stars > 0.35, "regions or stars carry the picture at " + scale.toFixed(3));
    const drew = map.log.calls.some((call) =>
      (call.name === "fill" || call.name === "stroke" || call.name === "fillRect" || call.name === "fillText") &&
      call.alpha > 0.01);
    assert.ok(drew, "the painter drew at scale " + scale.toFixed(3));
  }
});

test("a tile is washed in its holder's colour, from the Atlas's one territory read", async () => {
  const map = await bootZoom();
  const log = await map.at(0.062);
  assert.ok([...log.colours].some((colour) => colour.includes("77,134,214")), "Caldari blue");
  assert.ok([...log.colours].some((colour) => colour.includes("201,162,39")), "Amarr gold");
  assert.ok(log.colours.has("#26313d"), "an unheld region keeps the neutral border");
});

test("a bridge that cannot answer leaves the tiles neutral and says so", async () => {
  const map = await bootZoom({ territory: { available: false, reason: "bridge down" } });
  const log = await map.at(0.062);
  assert.ok(!([...log.colours].some((colour) => colour.includes("77,134,214"))));
  map.view.renderKey();
  assert.ok(map.html("atlaskey").includes("no territory read"));
});

test("the tiles take the hover and the click while they are the picture", async () => {
  const map = await bootZoom();
  await map.at(0.062);
  const box = map.view.tileBoxes.find((tile) => tile.index === 0);
  assert.ok(box);
  await map.pointer("pointermove", box.cx, box.cy);
  assert.strictEqual(map.view.hoverTile, 0);
  assert.strictEqual(map.view.hover, null);
  assert.ok(map.html("atlastip").includes("The Forge") && map.html("atlastip").includes("Caldari State"));
  await map.pointer("pointerdown", box.cx, box.cy);
  await map.pointer("pointerup", box.cx, box.cy);
  assert.ok(map.view.camera.scale > 0.062, "the camera flew in");
  assert.strictEqual(map.view.pinned, null);
});

test("a view's own marks hand over on the same terms the map under them does", async () => {
  const map = await bootZoom();
  const { mapAlphaAt, MAP_BANDS } = map.app.map;
  const [low, high] = MAP_BANDS.marks;
  const inside = mapAlphaAt((low + high) / 2);
  assert.ok(inside.marks > 0 && inside.marks < 1 && inside.coarseMarks > 0 && inside.coarseMarks < 1);
  assert.strictEqual(mapAlphaAt(high + 0.1).coarseMarks, 0);
  assert.strictEqual(mapAlphaAt(high + 0.1).marks, 1);
  for (let scale = 0.23; scale <= 2.5; scale *= 1.04) {
    const alpha = mapAlphaAt(scale);
    assert.ok(alpha.marks + alpha.coarseMarks > 0.9, "a mark is drawn at scale " + scale.toFixed(3));
  }
  assert.strictEqual(mapAlphaAt(0.062).coarseMarks, 0);
});

test("the camera flies between tiers, and says which one it is in", async () => {
  const map = await bootZoom();
  await map.at(0.95);
  assert.strictEqual(map.view.tier().key, "system");
  await map.fly("cluster");
  assert.strictEqual(map.view.tier().key, "cluster");
  assert.strictEqual(Math.round(map.view.camera.cx), 5000);
  await map.fly("region");
  assert.strictEqual(map.view.tier().key, "region");
  await map.fly("cluster");
  await map.fly("system");
  assert.strictEqual(map.view.tier().key, "system");
  assert.ok(map.view.camera.scale <= 2.5);
});

test("the bar keeps up with the camera rather than with the poll", async () => {
  const map = await bootZoom();
  await map.at(0.30, 2000, 2000);
  assert.match(map.where(), /over The Forge/);
  await map.at(0.30, 8000, 8000);
  assert.match(map.where(), /over Heimatar/);
  await map.at(0.062);
  assert.ok(!map.where().includes("over "));
  assert.ok(!map.where().includes("the whole cluster"), "the cluster tier still counts the systems");
});

test("the tier buttons, Whole cluster and the Trails switch are gone, and the key is one panel", async () => {
  const map = await bootZoom();
  const bar = map.html("atlasbar");
  assert.ok(!bar.includes("data-maptier") && !bar.includes("data-mapfit"), bar);
  assert.ok(!bar.includes("Whole cluster") && !bar.includes(">Cluster<") && !bar.includes(">Region<"));
  assert.ok(bar.includes("data-maphome"), "My pilot went with them");
  assert.ok(!map.html("atlaslayers").includes('data-atlaslayer="trails"'));
  assert.ok(!("territoryMapTrails" in map.app.territoryMap), "the trails switch outlived its row");
  const page = fs.readFileSync(path.join(__dirname, "panel.html"), "utf8");
  assert.ok(!page.includes('id="atlaslegend"'), "a second key is still on the stage");
  // The claim layers' rows and the stage's own rows share the one key, under one fold.
  const key = map.html("atlaskey");
  assert.ok(key.includes("data-terrmapkeyopen") && key.includes('class="kt"'), key);
});

// ---------------------------------------------------------------------------
// Ice and gas sites (#259 testing request)
// ---------------------------------------------------------------------------

const RESOURCE_SITES = {
  ok: true, available: true, serverTime: NOW, note: "Gas: one site per group of four systems.",
  counts: { gasLive: 2, gasRespawning: 1, gasNotSpawned: 1, iceSystems: 2, iceSystemsActive: 1 },
  gas: [
    { kind: "gas", systemID: 30000005, systemName: "Sasta", band: "highsec", siteName: "Boisterous Nebula",
      types: ["Vermillion Cytoserocin"], remaining: 1974, original: 2000, defended: false, state: "active" },
    { kind: "gas", systemID: 30000001, systemName: "Tanoo", band: "highsec", siteName: "Barren Perimeter Reservoir",
      types: ["Fullerite-C50", "Fullerite-C60"], remaining: 18000, original: 18000, defended: true, state: "active" },
    { kind: "gas", systemID: 30002000, systemName: "Spent", band: "lowsec", siteName: "Ghost Nebula",
      types: ["Mykoserocin"], remaining: 0, original: 900, defended: false, state: "completed", respawnAtMs: NOW + 2 * HOUR },
    { kind: "gas", systemID: 30003000, systemName: "Unvisited", band: "nullsec", types: [], state: "not_spawned" },
  ],
  ice: [
    { kind: "ice", systemID: 30004000, systemName: "Icy", band: "highsec", types: ["Blue Ice", "Glare Crust"], active: 2, state: "active" },
    { kind: "ice", systemID: 30004001, systemName: "Cold", band: "lowsec", types: ["White Glaze"], active: 0, state: "not_spawned" },
  ],
};
const WITH_CURSE = { ...RESOURCE_SITES,
  counts: { ...RESOURCE_SITES.counts, curseSystems: 1, curseSites: 3, curseSitesLive: 2 },
  curse: [{ kind: "curse", systemID: 30001000, systemName: "K-MGJ7", band: "Curse", types: [], sites: 3, live: 2, minedOut: 1,
    remaining: 1400, original: 1700, nextRenewAtMs: NOW + 4 * HOUR, state: "active" }] };

test("the Atlas lists ice and gas sites on request, filters them, and a row centres the map", async () => {
  const panel = await bootAtlas({ preset: "overview", resourceSites: RESOURCE_SITES });
  assert.ok(!panel.asked.some((url) => url.startsWith("api/resource-sites")), "read before anyone asked");
  await panel.poll();
  assert.ok(!panel.asked.some((url) => url.startsWith("api/resource-sites")), "the list is never polled");
  const clickSites = (action) => panel.fire("atlaslayers", "click", { closest: (sel) =>
    (sel === "button[data-atlassites]" ? { dataset: { atlassites: action } } : null) });
  await clickSites("open");
  let html = panel.html("atlaslayers");
  for (const text of ["Ice &amp; gas sites", "Sasta", "Boisterous Nebula", "Vermillion Cytoserocin",
    // The panel formats in the viewer's locale; en-ZA groups with a space.
    `${(1974).toLocaleString()} / ${(2000).toLocaleString()} units`, "undefended", "Fullerite-C50, Fullerite-C60", "defended", "depleted; a new site in its group after",
    "Unvisited", "gas site appears when a ship enters", "Blue Ice, Glare Crust", "2 belts live",
    "belts appear when a ship enters", "2 gas live", "1 of 2 ice systems live"]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("undefined"));
  await panel.fire("atlaslayers", "input", { id: "atlassitekind", value: "gas" });
  await panel.fire("atlaslayers", "input", { id: "atlassitetype", value: "Mykoserocin" });
  html = panel.html("atlaslayers");
  assert.ok(html.includes("Spent") && !html.includes("Sasta") && !html.includes("Icy"), html);
  await panel.fire("atlaslayers", "input", { id: "atlassitetype", value: "" });
  await panel.fire("atlaslayers", "input", { id: "atlassiteband", value: "highsec" });
  await panel.fire("atlaslayers", "input", { id: "atlassitespawned", value: "spawned" });
  html = panel.html("atlaslayers");
  assert.ok(html.includes("Sasta") && html.includes("Tanoo") && !html.includes("Unvisited") && !html.includes("Spent"), html);
  await panel.fire("atlaslayers", "click", { closest: (sel) =>
    (sel === "button[data-atlassite]" ? { dataset: { atlassite: "30000005" } } : null) });
  assert.strictEqual(panel.app.inspector.inspectorCurrent()?.id, "30000005");
});

test("the Atlas site list counts Curse ore sites per system and when the next one renews", async () => {
  const panel = await bootAtlas({ preset: "overview", resourceSites: WITH_CURSE });
  await panel.fire("atlaslayers", "click", { closest: (sel) =>
    (sel === "button[data-atlassites]" ? { dataset: { atlassites: "open" } } : null) });
  await panel.fire("atlaslayers", "input", { id: "atlassitekind", value: "curse" });
  const html = panel.html("atlaslayers");
  for (const text of ["K-MGJ7", "2 of 3 ore sites live",
    `${(1400).toLocaleString()} / ${(1700).toLocaleString()} units`, "1 mined out", "next renews in",
    "2 of 3 Curse ore sites live", "Curse ore"]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("Sasta") && !html.includes("Icy"), "the Curse filter shows only Curse rows");
  assert.ok(!html.includes("undefined"));
});

test("the site list says plainly when the server cannot answer", async () => {
  const panel = await bootAtlas({ preset: "overview",
    resourceSites: { ok: false, available: false, error: "Ice and gas site reads are unavailable.", gas: [], ice: [] } });
  await panel.fire("atlaslayers", "click", { closest: (sel) =>
    (sel === "button[data-atlassites]" ? { dataset: { atlassites: "open" } } : null) });
  assert.ok(panel.html("atlaslayers").includes("Ice and gas site reads are unavailable."));
});
