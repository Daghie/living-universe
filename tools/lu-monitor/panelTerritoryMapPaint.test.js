"use strict";
/**
 * The Atlas's claim layers, run against the real painter and a recording 2D context.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelTerritoryMapPaint.test.js
 *
 * `panelAtlas.test.js` stops at the markup, which is the right place for it
 * to stop: the shared DOM stub has no context and no layout, and its own comment
 * says a canvas answering null is better than a canvas answering a lie.
 *
 * That leaves the whole canvas half of this view with no cover at all, and it is
 * the half where a mistake is silent -- a mistyped context method throws inside
 * a requestAnimationFrame callback, where nothing on the page is watching. So
 * this file gives the stage a size and the canvas a context that records what
 * was called on it, and asks the painter to draw.
 *
 * Claim contours are tested by shape of work, not exact pixels. Fleet markers
 * are tested against projected stars: their position and heading carry meaning.
 * "The claim layer stops being drawn when its switch is off" is a fact about
 * the painter; "the blob is 240 px across" would be a fact about
 * the tuning, and would fail every time somebody adjusted a kernel.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createFakeDocument, mountModules } = require("./panelDom.js");

const NOW = 1_770_000_000_000;

// Twenty-four stars on the SDE's own lattice -- about 56 grid units apart, which
// is what makes neighbouring members of a claim merge into one region. Four rows
// of six, gated along each row, so a footprint has a believable shape to take.
const SYSTEMS = [];
const EDGES = [];
for (let i = 0; i < 24; i += 1) {
  SYSTEMS.push([
    30002600 + i,
    200 + (i % 6) * 56,
    200 + Math.floor(i / 6) * 56,
    i % 3 === 0 ? 0.6 : i % 3 === 1 ? 0.3 : -0.2,
    10000033, 20000376, "Star" + i,
  ]);
  if (i % 6) EDGES.push([i - 1, i]);
}
const STARMAP = {
  width: 900, height: 700, systems: SYSTEMS, edges: EDGES,
  regions: [[10000033, 300, 300, 24, "Heimatar"]],
  counts: { systemsOnMap: SYSTEMS.length, jumps: EDGES.length },
  namesLoaded: true,
};
const idOf = (index) => SYSTEMS[index][0];

// Two corporations of one faction, one of them with a hosted outpost on a
// planned supply link and a registered HQ the placement did not choose -- so
// every glyph the painter knows how to draw has something to draw it for.
const TERRITORY = {
  online: true, ok: true, available: true, serverTime: NOW,
  windowMs: 6 * 3_600_000, halfLifeMs: 3_600_000,
  eventWeights: { loss: 3, sighting: 2, threat: 2, hunt: 1 },
  areas: [{
    systemID: idOf(3), systemName: "Star3", security: 0.3, weight: 22.4,
    losses: 4, sightings: 3, threatReports: 1, hunts: 2,
    lastActivityAtMs: NOW - 60_000, ageMs: 60_000, corporationIDs: [1000059],
  }],
  areaCount: 1,
  hunts: [], huntCount: 0, activeHuntCount: 0,
  protection: [], protectionCount: 0, uncoveredCount: 0, unknownThreatCount: 0,
  sightings: [], sightingCount: 0, liveSightingCount: 0,
  diagnostics: [], diagnosticCount: 0,
  forces: { available: 1, committed: 0, grounded: 0, total: 1 },
  forcesByCorporation: [],
  territories: [
    {
      corporationID: 1000059, corporationName: "Six Kin Development",
      specialty: "mining",
      factionID: 500002, factionName: "Minmatar Republic", pirateFactionKey: null,
      registeredHQStationID: 1, operationalHQStationID: 2,
      registeredHQStationName: "Rens VI - Moon 8", registeredHQSystemID: idOf(20),
      headquartersReason: "Operational HQ scores higher", headquartersDisagree: true,
      rejected: [],
      bases: [
        { kind: "headquarters", stationID: 2, stationName: "Perold V", systemID: idOf(0),
          systemName: "Star0", security: 0.6, permission: "owned", hosted: false,
          operatingSystemIDs: [0, 1, 2, 3, 6, 7, 8, 9].map(idOf),
          supportPath: [], supplyStatus: null, reason: "6 resource routes" },
        { kind: "outpost", stationID: 3, stationName: "Bosena IV", systemID: idOf(14),
          systemName: "Star14", security: 0.3, permission: "explicit-allied-hosting",
          hosted: true, hostingReason: "Allied docking",
          operatingSystemIDs: [13, 14, 15, 19, 20].map(idOf),
          supportPath: [0, 6, 12, 14].map(idOf),
          supplyStatus: "planned-connection", reason: "1 hauling route" },
      ],
    },
    {
      corporationID: 1000107, corporationName: "Republic Security Services",
      factionID: 500002, factionName: "Minmatar Republic", pirateFactionKey: null,
      registeredHQStationID: 4, operationalHQStationID: 4,
      registeredHQStationName: "Amamake II", registeredHQSystemID: idOf(8),
      headquartersReason: "Registered HQ supports local operations",
      headquartersDisagree: false, rejected: [],
      bases: [{
        kind: "headquarters", stationID: 4, stationName: "Amamake II", systemID: idOf(8),
        systemName: "Star8", security: -0.2, permission: "owned", hosted: false,
        operatingSystemIDs: [6, 7, 8, 9, 12, 13, 14, 15].map(idOf),
        supportPath: [], supplyStatus: null, reason: "2 resource routes",
      }],
    },
    // A third corporation of the same faction, three jumps along row three from
    // anything the other two claim -- so the faction's footprint genuinely
    // arrives in two detached pieces and the neck has something to join.
    {
      corporationID: 1000108, corporationName: "Republic Fleet Ordnance",
      specialty: "patrol",
      factionID: 500002, factionName: "Minmatar Republic", pirateFactionKey: null,
      registeredHQStationID: 5, operationalHQStationID: 5,
      registeredHQStationName: "Star23 I", registeredHQSystemID: idOf(23),
      headquartersReason: "Holds the far end of the pipe",
      headquartersDisagree: false, rejected: [],
      bases: [{
        kind: "outpost", stationID: 5, stationName: "Star23 I", systemID: idOf(23),
        systemName: "Star23", security: 0.3, permission: "owned", hosted: false,
        operatingSystemIDs: [idOf(23)],
        supportPath: [], supplyStatus: null, reason: "1 patrol route",
      }],
    },
    // A second faction, so the all-factions view has two borders to draw rather
    // than one. Its claim sits at the far corner of the lattice: the point of the
    // view is one outline per empire, and two empires sharing a contour would
    // prove nothing about that.
    {
      corporationID: 1000200, corporationName: "Home Guard Inc",
      specialty: "patrol",
      factionID: 500003, factionName: "Caldari State", pirateFactionKey: null,
      registeredHQStationID: 6, operationalHQStationID: 6,
      registeredHQStationName: "Star17 I", registeredHQSystemID: idOf(17),
      headquartersReason: "Holds the eastern corner",
      headquartersDisagree: false, rejected: [],
      bases: [{
        kind: "headquarters", stationID: 6, stationName: "Star17 I", systemID: idOf(17),
        systemName: "Star17", security: 0.3, permission: "owned", hosted: false,
        operatingSystemIDs: [16, 17, 22].map(idOf),
        supportPath: [], supplyStatus: null, reason: "1 patrol route",
      }],
    },
  ],
  territoryCount: 4,
};

const PILOT_SYSTEMS = {
  ok: true, available: true, matched: 40,
  matchedInSpace: 22, matchedMaterialized: 7, matchedDocked: 18,
  systems: [0, 1, 2, 3, 6, 7].map((index, i) => ({
    systemID: idOf(index), pilots: 4 + i, inSpace: (i % 5) + 1,
    materialized: i % 3, docked: 2,
  })),
  homeSystems: [], corporation: null,
};

// Three fleets of the first corporation on the lattice, for the badge layer: a
// four-hull expedition one jump into its route and moving, a two-hull one on
// grid at its site, and a patrol dwelling at a gate. The counts are chosen so
// the pip layer has something to subtract: PILOT_SYSTEMS puts two undocked
// hulls in Star1 and four in Star3.
const FLEETS = [
  {
    flightID: "f-out", family: "miner", phase: "virtual_transit", activity: "mission_outbound",
    homeCorporationID: 1000059, homeCorporationName: "Six Kin Development", homeSystemID: idOf(0),
    currentSystemID: idOf(1), nextSystemID: idOf(2), routeSystemIDs: [0, 1, 2, 3].map(idOf), routeIndex: 1,
    destinationSystemID: idOf(3), destinationArrived: false, materialized: false, pilotCount: 4,
    // A barge wing -- second rung -- carrying a lead who has earned better than
    // the wing he is in. The badge draws the wing's own rung, so this reads as
    // II and not as the lead's "experienced": what the fleet flies is the
    // question, and one good pilot does not make a Retriever an exhumer.
    rung: 2,
    members: [{ hull: "Retriever", shipTypeID: 17478, role: "miner", skillTier: "entry" },
      { hull: "Retriever", shipTypeID: 17478, role: "miner", skillTier: "entry" },
      { hull: "Retriever", shipTypeID: 17478, role: "miner", skillTier: "competent" },
      { hull: "Procurer", shipTypeID: 17480, role: "lead", skillTier: "experienced" }],
    nextTransitionAtMs: NOW + 30_000, virtualTravel: null, journey: { kind: "mining_expedition", status: "outbound" },
    expedition: null, ore: [], roaming: null, freight: false, encounterID: null,
    contactFlightIDs: [], guardFlightIDs: [], escortsFlightID: null, lastTransitionReason: null,
  },
  {
    flightID: "f-site", family: "miner", phase: "duty_live", activity: "mission_arrived",
    homeCorporationID: 1000059, homeCorporationName: "Six Kin Development", homeSystemID: idOf(0),
    currentSystemID: idOf(3), nextSystemID: 0, routeSystemIDs: [0, 1, 2, 3].map(idOf), routeIndex: 3,
    destinationSystemID: idOf(3), destinationArrived: true, materialized: true, pilotCount: 2,
    // Ventures, whoever is flying them: first rung.
    rung: 1,
    members: [{ hull: "Venture", role: "miner", skillTier: "specialist" },
      { hull: "Venture", role: "lead", skillTier: "competent" }],
    nextTransitionAtMs: 0, virtualTravel: null, journey: { kind: "mining_expedition", status: "arrived" },
    expedition: null, ore: [{ typeID: 1, typeName: "Veldspar", quantity: 500 }], roaming: null, freight: false,
    encounterID: null, contactFlightIDs: [], guardFlightIDs: [], escortsFlightID: null, lastTransitionReason: null,
  },
  {
    flightID: "f-dwell", family: "police", phase: "gate_dwell", activity: "patrol",
    homeCorporationID: 1000059, homeCorporationName: "Six Kin Development", homeSystemID: idOf(6),
    currentSystemID: idOf(7), nextSystemID: idOf(8), routeSystemIDs: [6, 7, 8].map(idOf), routeIndex: 1,
    destinationSystemID: idOf(8), destinationArrived: false, materialized: false, pilotCount: 3,
    members: [{ hull: "Rupture", role: "lead" }, { hull: "Rifter", role: "wing" }, { hull: "Rifter", role: "wing" }],
    nextTransitionAtMs: NOW + 60_000, virtualTravel: null, journey: null, expedition: null, ore: [],
    roaming: null, freight: false, encounterID: null, contactFlightIDs: [], guardFlightIDs: [],
    escortsFlightID: null, lastTransitionReason: null,
  },
];

// The current four-band response. Three stars per band exercise set membership;
// resourceContext tests own the geography and approved moon policy.
const ORE_BANDS = {
  available: true, message: null, policyVersion: 3,
  systemIDs: { highsec: [0, 3, 6].map(idOf), nullsec: [2, 5, 8].map(idOf),
    corridor: [1, 4, 7].map(idOf), lowsec: [10, 13, 16].map(idOf) },
  supplies: {
    ...Object.fromEntries(["highsec", "nullsec", "corridor", "lowsec"].map(band =>
      [band, require("./resourceContext").describeBand(band)])),
  },
};

function fleetsFor(url, fleets) {
  const corp = new URL(String(url), "http://x/").searchParams.get("corp") || "";
  return {
    ok: true, available: true, serverTime: NOW,
    fleets: fleets.filter((row) => !corp || row.homeCorporationName === corp),
  };
}

// /api/fleet: one fleet by flight ID, out of the same rows.
function fleetFor(url, fleets) {
  const id = new URL(String(url), "http://x/").searchParams.get("id") || "";
  const fleet = fleets.find((row) => String(row.flightID) === id) || null;
  return { ok: true, available: true, serverTime: NOW, flightID: id, fleet,
    status: fleet ? "active" : "gone", systemID: fleet ? fleet.currentSystemID : 0 };
}

// Every call, the colour set on it and the alpha it was made at. The colours are
// recorded because two of this view's rules are colour rules -- a star outside
// the claim dims rather than disappears, and the security ramp is the panel's
// own -- and the alpha because a third one is: a faction's territory is filled
// lighter over the ground it spans than over the ground it claims. None of the
// three can be seen in the call list alone.
function recordingContext(log) {
  // The styles are recorded per call as well as into the colour set: the set
  // answers "was this colour ever used", which is enough for a ramp, and not
  // enough for a layer that draws one ring per system in one of two colours --
  // there, how many rings each band got is the assertion.
  const record = (name) => (...args) => {
    log.calls.push({ name, args, alpha: context.globalAlpha, lineWidth: context.lineWidth,
      strokeStyle: context.strokeStyle, fillStyle: context.fillStyle });
  };
  // The style fields a real save() pushes and a real restore() pops. Listed
  // rather than inferred, because the alpha a call was made at is an assertion
  // in this file: a save/restore that forgot globalAlpha would leave a layer's
  // fade leaking into the layer painted after it, and the cases that check a
  // fill is lighter over spanned ground than over claimed ground would start
  // passing or failing on which pass happened to run last.
  const STYLE = ["globalAlpha", "lineWidth", "font", "textAlign", "textBaseline",
    "lineJoin", "lineCap", "fillStyle", "strokeStyle"];
  const stack = [];
  const context = {
    globalAlpha: 1, lineWidth: 1, font: "",
    textAlign: "", textBaseline: "", lineJoin: "", lineCap: "",
    setTransform: record("setTransform"), clearRect: record("clearRect"),
    beginPath: record("beginPath"), closePath: record("closePath"),
    moveTo: record("moveTo"), lineTo: record("lineTo"), arc: record("arc"),
    arcTo: record("arcTo"),
    rect: record("rect"), fill: record("fill"), stroke: record("stroke"),
    fillRect: record("fillRect"), setLineDash: record("setLineDash"),
    fillText: record("fillText"), strokeText: record("strokeText"),
    measureText: () => ({ width: 40 }),
    // The marker styles that draw the client's own art. `drawImage` records the
    // source URL rather than the element, because which picture a badge is
    // carrying is the assertion -- a hull's icon, a window icon, or neither.
    drawImage: (image, ...rest) => {
      log.calls.push({ name: "drawImage", args: [image && image.src, ...rest],
        alpha: context.globalAlpha });
    },
    clip: record("clip"),
    save() {
      log.calls.push({ name: "save", args: [], alpha: context.globalAlpha });
      stack.push(STYLE.map((key) => context[key]));
    },
    restore() {
      log.calls.push({ name: "restore", args: [], alpha: context.globalAlpha });
      const held = stack.pop();
      if (held) STYLE.forEach((key, at) => { context[key] = held[at]; });
    },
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

// A claim that rings a system it does not include: the eight stars around Star7,
// with Star7 itself left out. One corporation, so the only thing that can put
// the middle inside the border is the rule that fills a pocket the claim already
// surrounds.
const RING_TERRITORY = {
  ...TERRITORY,
  territories: [{
    corporationID: 1000059, corporationName: "Six Kin Development", specialty: "mining",
    factionID: 500002, factionName: "Minmatar Republic", pirateFactionKey: null,
    registeredHQStationID: 2, operationalHQStationID: 2,
    registeredHQStationName: "Perold V", registeredHQSystemID: idOf(0),
    headquartersReason: "Operational HQ scores higher", headquartersDisagree: false,
    rejected: [],
    bases: [{
      kind: "headquarters", stationID: 2, stationName: "Perold V", systemID: idOf(0),
      systemName: "Star0", security: 0.6, permission: "owned", hosted: false,
      operatingSystemIDs: [0, 1, 2, 6, 8, 12, 13, 14].map(idOf),
      supportPath: [], supplyStatus: null, reason: "8 resource routes",
    }],
  }],
  territoryCount: 1,
};

// Two claimed stars one gate apart and a long way apart on the layout. This SDE
// is schematic: most gates are a lattice step, and some are the long straight
// lines that cross the whole map. A join drawn as a kernel per system on the
// route holds together on the first kind and comes apart on the second.
const PIPE_STARMAP = {
  width: 900, height: 700,
  systems: [
    [30002600, 200, 200, 0.6, 10000033, 20000376, "Near"],
    [30002601, 700, 200, 0.3, 10000033, 20000376, "Far"],
  ],
  edges: [[0, 1]],
  regions: [[10000033, 400, 300, 2, "Heimatar"]],
  counts: { systemsOnMap: 2, jumps: 1 },
  namesLoaded: true,
};
const PIPE_TERRITORY = {
  ...TERRITORY,
  areas: [], areaCount: 0,
  territories: [{
    corporationID: 1000059, corporationName: "Six Kin Development", specialty: "mining",
    factionID: 500002, factionName: "Minmatar Republic", pirateFactionKey: null,
    registeredHQStationID: 2, operationalHQStationID: 2,
    registeredHQStationName: "Near I", registeredHQSystemID: 30002600,
    headquartersReason: "Operational HQ scores higher", headquartersDisagree: false,
    rejected: [],
    bases: [{
      kind: "headquarters", stationID: 2, stationName: "Near I", systemID: 30002600,
      systemName: "Near", security: 0.6, permission: "owned", hosted: false,
      operatingSystemIDs: [30002600, 30002601],
      supportPath: [], supplyStatus: null, reason: "1 resource route",
    }],
  }],
  territoryCount: 1,
};

/* The same twenty-four stars, the same claim and the same three fleets, spread
   over a real cluster's grid and split down the middle into two regions.

   The coordinates are load-bearing rather than tidy. The tier bands are
   constants in screen pixels per grid unit, calibrated against a cluster 10,000
   units wide; the lattice above is 280 units across, so every scale taken of it
   is a tier out from where the same picture sits in the panel. On this grid a
   1200x700 stage fits the whole map at 0.07, which is the cluster tier -- the
   tiles solid, the stars gone, and the bases and fleets carried by whatever
   `paintTiles` draws on the boxes.

   The split is by column, so the three fleets' shared route 0->1->2->3 runs out
   of Heimatar and into Metropolis: two of them are on it, which is an arrow with
   a two on it rather than a line nobody can weigh. `describeMap` derives
   `regionLinks` on the real thing; it is written out here because the front end
   reads it and does not care who computed it. */
const TIER_STARMAP = {
  ...STARMAP,
  width: 10000,
  height: 10000,
  systems: SYSTEMS.map((row, i) => {
    const column = i % 6;
    const out = row.slice();
    out[1] = 1200 + column * 1400;
    out[2] = 3800 + Math.floor(i / 6) * 800;
    out[4] = column < 3 ? 10000033 : 10000034;
    return out;
  }),
  // [regionID, x, y, systems, name, high, low, null]
  regions: [
    [10000033, 2600, 5000, 12, "Heimatar", 4, 4, 4],
    [10000034, 6800, 5000, 12, "Metropolis", 4, 4, 4],
  ],
  regionLinks: [[0, 1, 3]],
  constellations: [],
  constellationLinks: [],
};

// The tiles' corner badges, by the one radius nothing else on this stage uses.
const tileBadges = (map) => map.log.calls
  .filter((call) => call.name === "arc" && call.args[2] === 8.5)
  .map((call) => call.args.slice(0, 2));

// The rings in each filled layer, in the order the layers were painted.
// `tracePath` closes once per ring and the fill follows, so the closes between
// a path opening and its fill are that layer's rings.
function filledRings(map) {
  const names = map.names();
  const out = [];
  names.forEach((name, index) => {
    if (name !== "fill") return;
    let opened = index;
    while (opened >= 0 && names[opened] !== "beginPath") opened -= 1;
    out.push(map.log.calls.slice(opened, index)
      .filter((call) => call.name === "closePath").length);
  });
  return out;
}

async function bootMap({
  starmap = STARMAP,
  territory = TERRITORY,
  fleets = FLEETS,
  overlays = {},
  oreBands = ORE_BANDS,
  nowMs = NOW,
  // The client shared cache. Present by default so the hover's hull chips draw
  // their art; `{ available: false }` asks for the no-art fallback.
  art = { available: true, chrome: [] },
  // Whether this boot has an Image constructor at all.
  //
  // Off by default, and that default is what keeps the rest of this file
  // honest: with no Image the art layer records every URL as a miss and every
  // painter draws its vector fallback, which is exactly the stage the other
  // hundred cases here were written against. The marker-style cases turn it on.
  images = false,
} = {}) {
  const log = { calls: [], colours: new Set() };
  const asked = [];
  const { document, nodes, listeners } = createFakeDocument();

  // The stub makes nodes on demand, so the size and the context are added by
  // wrapping the factory rather than by walking a finished map.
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
    }
    return node;
  };

  const context = {
    console, Date: class extends Date { static now() { return nowMs; } }, Math, JSON, URL, URLSearchParams, setImmediate,
    // A clock that moves, because the camera's flights are eased against it --
    // clicking a tile or the badge on its corner is a flight into the region,
    // and a frozen one would leave every flight at t=0 for ever.
    performance: (() => {
      let at = nowMs;
      return { now: () => (at += 250) };
    })(),
    setTimeout: () => 0, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    // Deferred, exactly as a browser's is. A synchronous one would run the
    // callback before `view.frame` was assigned the handle, leaving the flag
    // set for good -- so every later frame would be skipped and this whole file
    // would pass by drawing nothing.
    requestAnimationFrame: (fn) => { setImmediate(fn); return 1; },
    cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 2, addEventListener() {}, location: { href: "http://x/" } },
    location: { href: "http://x/" },
    navigator: { userAgent: "node" },
    async fetch(url) {
      asked.push(String(url));
      const route = String(url).split("?", 1)[0];
      const body = route === "api/territory" ? territory
        : route === "api/territory/resources" ? oreBands
        : route === "api/map" ? starmap
          : route === "api/pilots/systems" ? PILOT_SYSTEMS
            : route === "api/fleets" ? fleetsFor(url, fleets)
            : route === "api/fleet" ? fleetFor(url, fleets)
              : route === "api/hiring" ? { online: true, pilots: [], packages: [] }
                : route === "api/art" ? art
                  : { available: false, nowMs: 1, namesLoaded: true, contracts: [], message: "-" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  // A decode that lands, deferred exactly as a browser's is. Synchronous onload
  // would resolve the bitmap inside `artBitmap` before it had recorded the
  // pending miss, so the very first frame would draw art -- and the thing worth
  // covering here is that the second one does, off the scheduled repaint.
  if (images) {
    context.Image = class {
      set src(value) {
        this._src = value;
        setImmediate(() => { if (this.onload) this.onload(); });
      }
      get src() { return this._src; }
    };
  }
  context.globalThis = context;

  const app = await mountModules("main.js", context);
  const settle = async (times = 8) => {
    for (let i = 0; i < times; i += 1) await new Promise((r) => setImmediate(r));
  };
  await settle(2);
  // The Atlas, on the preset that reproduces the old Territory map: claims,
  // hunting grounds, bases, fleets and routes, with the bases named.
  app.shell.selectTab("atlas");
  await settle();
  await app.atlas.applyAtlasPreset("territory");
  await settle();

  const fire = async (id, type, target) => {
    for (const handler of listeners.get(id + ":" + type) || []) handler({ target });
    await settle();
  };

  const api = {
    app,
    log,
    asked,
    nodes,
    async pointer(type, x, y) {
      for (const handler of listeners.get("atlascanvas:" + type) || []) {
        handler({ clientX: x, clientY: y, pointerId: 1 });
      }
      await settle();
    },
    // The zoom, driven the way an operator drives it. The camera is not exported
    // and should not be: what the fan opening depends on is the scale the wheel
    // left behind, so the test has to turn the wheel to ask about it.
    async wheel(x, y, deltaY) {
      for (const handler of listeners.get("atlascanvas:wheel") || []) {
        handler({ clientX: x, clientY: y, deltaY, preventDefault() {} });
      }
      await settle();
    },
    reset() { log.calls.length = 0; log.colours.clear(); },
    names: () => log.calls.map((call) => call.name),
    // Every text the frame printed, which is how a tile's fleet count and a
    // star's name are told apart without a rasteriser.
    texts: () => log.calls.filter((call) => call.name === "fillText")
      .map((call) => String(call.args[0])),
    count: (name) => log.calls.filter((call) => call.name === name).length,
    // Leaving the Atlas and coming back, which is what the old view switch did.
    view: async (name) => {
      app.shell.selectTab(name === "map" ? "atlas" : "territory");
      await settle();
    },
    pick: (value) => fire("atlaslayers", "input", { id: "atlasscope", value }),
    // The old fill names, spelled the Atlas's way: the territory fill is the
    // security fill, which dims the stars outside the claim while claims are on.
    fill: (value) => fire("atlaslayers", "input",
      { id: "atlasfill", value: value === "territory" ? "security" : value }),
    colour: value => fire("atlaslayers", "input",
      { id: "atlasfill", value: value === "sec" ? "security" : "role:" + value }),
    namesMode: value => fire("atlaslayers", "input", { id: "atlasnames", value }),
    icons: value => fire("atlaslayers", "input", { id: "atlasicons", value }),
    // Every picture drawn this frame, by the URL it came from.
    images: () => log.calls.filter((call) => call.name === "drawImage")
      .map((call) => String(call.args[0])),
    base: value => fire("atlaskey", "click", {
      closest: selector => selector === "button[data-terrmapbase]" ? { dataset: { terrmapbase: value } } : null,
    }),
    toggle: (name) => fire("atlaslayers", "click", {
      closest: (sel) => (sel === "button[data-atlaslayer]"
        ? { dataset: { atlaslayer: name } } : null),
    }),
    // One press on a fleet-type filter row.
    kind: (name) => fire("atlaslayers", "click", {
      closest: (sel) => (sel === "button[data-atlaskind]" ? { dataset: { atlaskind: name } } : null),
    }),
    key: () => fire("atlaskey", "click", {
      closest: (sel) => (sel === "button[data-terrmapkeyopen]" ? { dataset: {} } : null),
    }),
    html: (id) => nodes.get(id).innerHTML,
  };
  const overlayState = { ships: false, fleets: true, routes: true, flow: false, ...overlays };
  for (const [name, enabled] of Object.entries(overlayState)) {
    const key = "territoryMap" + name[0].toUpperCase() + name.slice(1);
    if (app.territoryMap[key] !== enabled) await api.toggle(name);
  }
  return api;
}

test("a frame of the map is actually painted, and it clears before it draws", async () => {
  const map = await bootMap();
  map.reset();
  await map.pick("corp:1000059");

  assert.ok(map.log.calls.length > 0, "the painter drew nothing at all");
  // Not batching over a previous frame: this painter keeps no retained scene,
  // so a frame that did not clear would accumulate every pan it had ever done.
  assert.ok(map.count("clearRect") > 0, "the frame was not cleared");
  assert.ok(map.count("setTransform") > 0, "the device-pixel transform was not set");
  assert.ok(map.count("arc") > 0, "no stars were drawn");
});

test("the claim is its own layer: its switch draws it, and the fill no longer decides", async () => {
  const map = await bootMap();
  await map.pick("corp:1000059");
  const claimFills = () => map.log.calls.filter((call) => call.name === "fill" && call.args[0] === "evenodd").length;

  map.reset();
  await map.fill("territory");
  // The mining colour is only ever set for a mining outpost's glyph, so it is
  // the cheapest witness that the base layer ran. It used to be `rect`, which
  // stopped being specific when each outpost type got its own silhouette.
  assert.ok(map.log.colours.has("#8fce5a"), "the outpost glyph was not drawn");
  // A dashed stroke is the supply route and the hosted base, both of which are
  // claim facts rather than star facts.
  assert.ok(map.log.calls.some((call) => call.name === "setLineDash" && call.args[0].length > 0),
    "nothing was drawn dashed, so no supply route and no hosted base");
  assert.ok(claimFills() > 0, "the claim was not drawn under the security fill");

  // The activity ramp used to switch the claim off. On the Atlas the fill is the
  // colour of the stars and nothing else, so the claim stays under it: whose
  // ground the busy lowsec is in is the question both are opened to answer.
  map.reset();
  await map.fill("activity");
  assert.ok(map.log.colours.has("#8fce5a"), "base toggles also apply over activity colours");
  assert.ok(claimFills() > 0, "the activity fill took the claim away");

  // The claims switch is what takes it away, and it takes only the claim: the
  // bases are a layer of their own and the stars are still drawn.
  map.reset();
  await map.toggle("claims");
  assert.strictEqual(map.app.territoryMap.territoryMapClaims, false);
  assert.strictEqual(claimFills(), 0, "the claim survived its own switch");
  assert.ok(map.log.colours.has("#8fce5a"), "switching the claim off took the bases with it");
  assert.ok(map.count("arc") > 0, "the stars stopped being drawn too");

  map.reset();
  await map.toggle("bases");
  assert.ok(!map.log.colours.has("#8fce5a"), "the bases survived their own switch");
});

test("a star outside the claim is dimmed rather than dropped", async () => {
  // The rule the whole view rests on: the outline is a rendering of a set of
  // systems, and a set is only countable against the systems it excludes. If
  // the outside stars were skipped, the claim would have no shape to have.
  const map = await bootMap();
  map.reset();
  await map.pick("corp:1000059");

  const { colours } = map.log;
  const bright = ["#57b87a", "#e0b341", "#d4614e"];
  const dim = ["#2e5c42", "#6f5c2a", "#6a352c"];
  assert.ok(bright.some((colour) => colours.has(colour)),
    "no star was drawn in the panel's own security colours");
  assert.ok(dim.some((colour) => colours.has(colour)),
    "nothing was drawn in the outside-the-claim ramp, so the excluded stars are gone");
});

test("the pip overlay is the difference between two frames of the same map", async () => {
  const map = await bootMap();
  await map.pick("corp:1000059");

  // The test starts with pips off; the first toggle turns them on.
  map.reset();
  await map.toggle("ships");
  const with_ = map.count("arc");
  assert.strictEqual(map.app.territoryMap.territoryMapShips, true);

  map.reset();
  await map.toggle("ships");
  const without = map.count("arc");
  assert.strictEqual(map.app.territoryMap.territoryMapShips, false);

  // Every pip is an arc, filled or hollow, so turning them on can only add.
  assert.ok(with_ > without,
    `the pips drew nothing: ${without} arcs without them, ${with_} with`);
});

// A pip is the one arc drawn at these two radii, so counting them is counting
// the pips and nothing else on the canvas.
const pipArcs = (map) => map.log.calls.filter((call) =>
  call.name === "arc" && (call.args[2] === 2.9 || call.args[2] === 2.7)).length;

// At this zoom the stars have radius 5.5. Their recorded centres give us the
// projection without reaching into the camera or copying its fit calculation.
function projectedStar(map, index) {
  const stars = map.log.calls.filter(call => call.name === "arc" && call.args[2] === 5.5);
  const xs = [...new Set(stars.map(call => call.args[0]))].sort((a, b) => a - b);
  const ys = [...new Set(stars.map(call => call.args[1]))].sort((a, b) => a - b);
  assert.strictEqual(xs.length, 6, "the whole star lattice must be visible");
  assert.strictEqual(ys.length, 4);
  return [xs[index % 6], ys[Math.floor(index / 6)]];
}

function badgeCentres(map) {
  return map.log.calls.filter(call => call.name === "arc" && call.args[2] === 10.5)
    .map(call => call.args.slice(0, 2));
}

// The badge plate at whatever size the zoom is drawing it: an arc filled in the
// stage's own background -- a state ring is a stroke with no fill, and the count
// in the corner is filled in the owner's colour -- and the widest of those, so a
// star drawn on the same dark plate is not mistaken for one.
function badgeDiscs(map) {
  return map.log.calls
    .filter(call => call.name === "arc" && call.fillStyle === "#070a0d")
    .map(call => ({ x: call.args[0], y: call.args[1], r: call.args[2] }))
    .sort((a, b) => b.r - a.r);
}

function nearPoint(actual, expected) {
  assert.ok(Math.hypot(actual[0] - expected[0], actual[1] - expected[1]) < 1e-6,
    `expected ${expected}, got ${actual}`);
}

test("a fleet badge sits above its star and its arrow points to the next gate", async () => {
  const map = await bootMap({ fleets: [{ ...FLEETS[0], nextSystemID: idOf(7) }],
    overlays: { ships: false, fleets: true, routes: false } });
  map.reset();
  await map.pick("corp:1000059");
  const [sx, sy] = projectedStar(map, 1);
  const [badge] = badgeCentres(map);
  assert.strictEqual(badgeCentres(map).length, 1);
  // The one marker this star wears takes the top slot of its ring, and the ring
  // clears the star: the star's own radius, the badge's, and a gap.
  nearPoint(badge, [sx, sy - 18.6]);

  // The next gate is below; the final destination is to the right. A heading
  // aimed at the destination would still draw a plausible triangle.
  const next = projectedStar(map, 7);
  const dx = next[0] - badge[0], dy = next[1] - badge[1];
  const distance = Math.hypot(dx, dy);
  const tip = [badge[0] + dx / distance * 18.5, badge[1] + dy / distance * 18.5];
  assert.ok(map.log.calls.some(call => call.name === "moveTo" &&
    Math.hypot(call.args[0] - tip[0], call.args[1] - tip[1]) < 1e-6),
  "no arrow tip toward the next gate");
});

test("clicking a painted badge opens the fleet in the inspector, ahead of its star", async () => {
  const map = await bootMap({ fleets: [FLEETS[0]], overlays: { fleets: true, ships: false } });
  const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
  map.reset();
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  assert.ok(map.nodes.get("atlastip").innerHTML.includes("Retriever"), "fleet tooltip missing");
  assert.ok(map.nodes.get("atlastip").innerHTML.includes("open it in the inspector"),
    "the hover does not say what the click does");
  // This point is inside both the badge hit radius and the star's hit radius.
  await map.pointer("pointerdown", x, y + 12);
  await map.pointer("pointerup", x, y + 12);
  await settle();
  // The pinned card that used to open beside the stage is the inspector now: the
  // badge opens the fleet there, and the open fleet is the one lit on the stage.
  const open = map.app.inspector.inspectorCurrent();
  assert.ok(open, "the click opened nothing");
  assert.strictEqual(open.type + ":" + open.id, "fleet:f-out");
  assert.strictEqual(map.app.territoryMap.territoryMapPinnedFleet, "f-out");
  assert.strictEqual(map.app.territoryMap.territoryMapPinned, 0, "click also pinned the star");
  assert.ok(map.asked.includes("api/fleet?id=f-out"), "the inspector did not read the fleet");
  assert.ok(map.nodes.get("insphead").innerHTML.includes("Expedition"), map.nodes.get("insphead").innerHTML);

  await map.toggle("fleets");
  assert.strictEqual(map.app.atlasView.atlas.overlayAt(x, y), null, "hidden badge kept its hit target");
});

test("clicking a base badge opens that base, keyed by station and corporation", async () => {
  const map = await bootMap({ fleets: [], overlays: { fleets: false, ships: false } });
  const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
  map.reset();
  await map.pick("corp:1000059");
  const view = map.app.atlasView.atlas;
  // The badge's own hit target, as the frame registered it: base tokens carry the
  // server's IDs rather than a display name.
  let token = null;
  let at = null;
  for (let px = 0; px < 1200 && !token; px += 3) {
    for (let py = 0; py < 700 && !token; py += 3) {
      const found = view.overlayAt(px, py);
      if (found && found.startsWith("base:")) { token = found; at = [px, py]; }
    }
  }
  assert.ok(token, "no base badge registered a hit target");
  assert.match(token, /^base:\d+-1000059$/);
  await map.pointer("pointermove", at[0], at[1]);
  assert.ok(map.nodes.get("atlastip").innerHTML.includes("open it in the inspector"));
  await map.pointer("pointerdown", at[0], at[1]);
  await map.pointer("pointerup", at[0], at[1]);
  await settle();
  const open = map.app.inspector.inspectorCurrent();
  assert.strictEqual(open.type + ":" + open.id, token);
});

test("hovering a star names the bases and the fleets in it, not how many may work it", async () => {
  // "Five corporations may work here" was the operating-area footprint read
  // back as a number -- and the footprint is already the shape under the
  // pointer, drawn and tinted by depth. The hover is the one place with room
  // for the fact the picture cannot carry.
  const map = await bootMap();
  await map.pick("corp:1000059");
  const hover = async (index) => {
    const [x, y] = projectedStar(map, index);
    await map.pointer("pointermove", x, y);
    return map.nodes.get("atlastip").innerHTML;
  };

  // Star0 holds the headquarters. Star3 is where the two-hull fleet is sitting
  // at its site, and Star3 is inside the same operating area -- which is what
  // the old line would have counted and this one does not.
  const base = await hover(0);
  assert.ok(!/may work here/.test(base), base);
  assert.ok(base.includes("Six Kin Development") && base.includes("headquarters"), base);

  const tip = await hover(3);
  assert.ok(!/may work here/.test(tip), tip);
  assert.ok(/2 ships/.test(tip), "the fleet standing in it is not listed: " + tip);

  // And with the badges relabelled, the hover follows: the same fleet reads as
  // the rung it flies on rather than as two hulls.
  await map.toggle("tier");
  const tiered = await hover(3);
  assert.ok(tiered.includes("Tier I"), tiered);
  assert.ok(!/2 ships/.test(tiered), tiered);
});

test("a crossing fleet advances along its gate and clamps to the crossing segment", async () => {
  for (const [elapsed, fraction] of [[-100, 0.35], [250, 0.425], [500, 0.5], [1200, 0.65]]) {
    const map = await bootMap({ nowMs: NOW + elapsed, overlays: { fleets: true, routes: false },
      fleets: [{ ...FLEETS[0], phase: "mission_transit", nextSystemID: idOf(7),
        virtualTravel: { startedAtMs: NOW, durationMs: 1000, arrivesAtMs: NOW + 1000 } }] });
    map.reset();
    await map.pick("corp:1000059");
    const from = projectedStar(map, 1), to = projectedStar(map, 7);
    assert.strictEqual(badgeCentres(map).length, 1);
    nearPoint(badgeCentres(map)[0], [from[0] + (to[0] - from[0]) * fraction,
      from[1] + (to[1] - from[1]) * fraction]);
  }
});

test("fleets of one kind stack until the jump has room to give each its own slot", async () => {
  const map = await bootMap({ overlays: { fleets: true, routes: false },
    fleets: [FLEETS[0], { ...FLEETS[0], flightID: "f-sibling" }] });
  map.reset();
  await map.pick("corp:1000059");
  const [x, y] = projectedStar(map, 1);

  /* The fit scale puts a jump at about 52 px, and a ring giving both badges a
     slot is 58 px across -- so at this zoom the two are one slot, stacked, each
     offset by a sliver. Both are mining fleets: it is the *kind* that holds the
     slot, so a mining fleet and a patrol in this system would be two marks here
     rather than one pile of two. */
  const stacked = badgeCentres(map).sort((a, b) => a[1] - b[1]);
  assert.strictEqual(stacked.length, 2);
  nearPoint(stacked[0], [x - 1.7, y - 20.1]);
  nearPoint(stacked[1], [x + 1.7, y - 17.1]);

  // Zoomed in, the jump is 94 px and each badge has a slot of its own on a ring
  // that clears the star.
  map.reset();
  await map.wheel(600, 350, -370);
  const [zx, zy] = projectedStar(map, 1);
  const fanned = badgeCentres(map).sort((a, b) => a[1] - b[1]);
  assert.strictEqual(fanned.length, 2);
  nearPoint(fanned[0], [zx, zy - 18.6]);
  nearPoint(fanned[1], [zx, zy + 18.6]);

  // And either way each badge is its own fleet's hit target.
  const picked = [];
  for (const [bx, by] of fanned) {
    await map.pointer("pointerdown", bx, by);
    await map.pointer("pointerup", bx, by);
    picked.push(map.app.territoryMap.territoryMapPinnedFleet);
  }
  assert.deepStrictEqual(picked.sort(), ["f-out", "f-sibling"]);
});

test("two kinds in one system are two marks at every zoom, and never the same slot", async () => {
  const map = await bootMap({ overlays: { fleets: true, routes: false },
    fleets: [FLEETS[0], { ...FLEETS[0], flightID: "f-patrol", family: "police" }] });
  map.reset();
  await map.pick("corp:1000059");
  const [x, y] = projectedStar(map, 1);
  const centres = badgeCentres(map);
  assert.strictEqual(centres.length, 2);
  // Two kinds are two slots even stacked, so neither badge is under the other.
  const apart = Math.hypot(centres[0][0] - centres[1][0], centres[0][1] - centres[1][1]);
  assert.ok(apart > 21, `two kinds landed ${apart.toFixed(1)} px apart, inside one badge`);
  for (const [bx, by] of centres) {
    assert.ok(Math.hypot(bx - x, by - y) > 10.5 + 5.5,
      "a badge was drawn over the star it belongs to");
  }
});

test("markers grow at the top of the zoom, where there is room for them", async () => {
  const map = await bootMap({ fleets: [FLEETS[0]], overlays: { fleets: true, routes: false } });
  await map.pick("corp:1000059");
  const [sx, sy] = projectedStar(map, 1);
  map.reset();
  // Two hard pulls on the wheel, about the star the fleet is in so it is still
  // on the stage at the end of them: past 1.8 the badge starts growing, and it
  // is 40% bigger by the time the camera is at the ceiling.
  await map.wheel(sx, sy, -400);
  await map.wheel(sx, sy, -400);
  const [disc] = badgeDiscs(map);
  assert.ok(disc, "no fleet badge was drawn");
  assert.ok(disc.r > 13 && disc.r < 15.5, `the badge did not grow with the zoom: ${disc.r}`);
});

test("the hover names a fleet's composition once per hull type, with its art", async () => {
  const map = await bootMap({ fleets: [FLEETS[0]], overlays: { fleets: true, ships: false } });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;

  // Three Retrievers and a Procurer. The line this replaced read "Retriever,
  // Retriever, Retriever, Procurer" -- the composition said by repeating
  // itself, in a tooltip that is read in the second the pointer rests.
  assert.ok(tip.includes("<b>3&times;</b>Retriever"), tip);
  assert.ok(tip.includes("Procurer"), tip);
  assert.ok(!tip.includes("Retriever, Retriever"), tip);
  assert.strictEqual(tip.split("background-image:url(icon/17478)").length - 1, 1,
    "one chip per type, not one per hull: " + tip);
  assert.ok(tip.includes("background-image:url(icon/17480)"), tip);
});

test("a hull the icon cache cannot place is still named", async () => {
  // A type the SDE join could not resolve comes back as 0, which is what
  // `thumb()` treats as no art. The chip is then the count and the name, which
  // is the whole reason neither is left to the picture.
  const map = await bootMap({ overlays: { fleets: true, ships: false },
    fleets: [{ ...FLEETS[0], members: FLEETS[0].members.map((m) => ({ ...m, shipTypeID: 0 })) }] });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;
  assert.ok(!tip.includes("background-image:url(icon/"), tip);
  assert.ok(tip.includes("<b>3&times;</b>Retriever"), tip);
});

test("the hover carries the state badge, the hold, and the route strip", async () => {
  // A hover used to make you read a sentence to learn a wing was at work, and
  // say nothing at all about what was in its hold or how far along its route it
  // was -- three questions the side column already answered, for a fleet you
  // had to click to open. The badge is seen rather than read, the ore is the
  // ore, and the strip is the same one the fleet column draws.
  const map = await bootMap({ fleets: [FLEETS[1]], overlays: { fleets: true, ships: false } });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;

  assert.ok(tip.includes('<span class="badge b-work">at work</span>'), tip);
  assert.ok(tip.includes("<b>500&times;</b>Veldspar"), tip);
  assert.ok(tip.includes("background-image:url(icon/1)"), tip);
  assert.ok(tip.includes('<div class="strip">'), tip);
  // Four systems on the route, three of them flown: one cell per system, and
  // the one the wing is standing in outlined rather than filled.
  assert.strictEqual(tip.split('<i class="').length - 1, 4, tip);
});

test("a threatened fleet wears a dashed amber ring and a countdown, and only a live fight is red", async () => {
  // A miner at its own belt that the legacy lane has picked as a target. Nothing is in
  // space for the fight yet, so the badge must not say it is fighting -- which is what
  // sent a player warping to an empty belt in Faurent.
  const threatened = {
    ...FLEETS[1], flightID: "f-threat", journey: null, expedition: null, activity: "mining",
    encounterID: "LUC-1", contactFlightIDs: ["f-raider"],
    encounter: { phase: "staging", side: "defender", startsAtMs: NOW + 4 * 60_000 },
  };
  const map = await bootMap({ fleets: [threatened], overlays: { fleets: true, ships: false } });
  map.reset();
  await map.pick("corp:1000059");
  const dashes = map.log.calls.filter((call) => call.name === "setLineDash").map((call) => call.args[0].join("/"));
  assert.ok(dashes.includes("3.2/2.6"), "no threat ring: " + [...new Set(dashes)].join(" "));
  assert.ok(map.log.colours.has("#e0b341"), [...map.log.colours].join(" "));
  // The rings drawn round the badge itself: a live fight adds an outer red one.
  const ringsAt = (view) => {
    const [[cx, cy]] = badgeCentres(view);
    return new Set(view.log.calls.filter((call) => call.name === "arc" &&
      Math.hypot(call.args[0] - cx, call.args[1] - cy) < 1e-6).map((call) => call.args[2].toFixed(2))).size;
  };
  const threatRings = ringsAt(map);

  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;
  assert.ok(tip.includes("threatened"), tip);
  assert.ok(tip.includes("attackers arrive in"), tip);
  assert.ok(tip.includes("Mining in"), "a miner at its own belt is not on an expedition: " + tip);
  assert.ok(!tip.includes("Expedition to"), tip);

  const engaged = await bootMap({ overlays: { fleets: true, ships: false },
    fleets: [{ ...threatened, encounter: { ...threatened.encounter, phase: "active" } }] });
  engaged.reset();
  await engaged.pick("corp:1000059");
  assert.strictEqual(ringsAt(engaged), threatRings + 1, "a scheduled fight was drawn as a live one");
  const [[ex, ey]] = badgeCentres(engaged);
  await engaged.pointer("pointermove", ex, ey);
  assert.ok(engaged.nodes.get("atlastip").innerHTML.includes("engaged"), engaged.nodes.get("atlastip").innerHTML);
});

test("a convoy's hover names its manifest and what the shipment is worth", async () => {
  // The value is the freight job's own estimate -- the number the runtime
  // already sizes an escort from -- so a convoy worth stopping reads as one
  // without opening it. A mining wing gets no such line: ore in a hold has not
  // been priced by anybody yet.
  const map = await bootMap({ overlays: { fleets: true, ships: false }, fleets: [{
    ...FLEETS[2], flightID: "f-haul", family: "hauler", activity: "freight",
    members: [{ hull: "Badger", shipTypeID: 648, role: "hauler" }],
    pilotCount: 1,
    cargo: { items: [{ typeID: 34, typeName: "Tritanium", quantity: 1_340_000 }], valueISK: 412_000_000 },
  }] });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;

  // Grouped by the host's own locale, as every other quantity in this panel is,
  // so the separator is whatever `toLocaleString` gives rather than a comma.
  assert.ok(tip.includes("<b>" + (1_340_000).toLocaleString() + "&times;</b>Tritanium"), tip);
  assert.ok(tip.includes("background-image:url(icon/34)"), tip);
  assert.ok(tip.includes("<b>412.0M</b> ISK"), tip);
});

test("a wing at work says what it is cutting and when the hold lands", async () => {
  // A wing's ore does not accumulate as you watch it: the runtime resolves a
  // whole duty as one transaction when the dwell expires, so "at work" is
  // exactly the phase with nothing in the ledger. Drawing nothing there read as
  // a broken hover on the fleet you are most likely watching, and a running
  // total would have been invented -- there is none to read.
  const map = await bootMap({ overlays: { fleets: true, ships: false }, fleets: [{
    ...FLEETS[1], ore: [], nextTransitionAtMs: NOW + 120_000,
    duty: { anchorID: 40_000_001, anchorName: "Asteroid Belt 3", resourceFamily: "ore",
      ore: [{ typeID: 1230, typeName: "Veldspar" }, { typeID: 1228, typeName: "Scordite" }] },
  }] });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;

  assert.ok(tip.includes('<span class="badge b-work">at work</span>'), tip);
  // The ore by name and icon, richest rock first, from the belt this trip chose.
  assert.ok(tip.includes("background-image:url(icon/1230)"), tip);
  assert.ok(tip.includes("Veldspar"), tip);
  assert.ok(tip.includes("Scordite"), tip);
  assert.ok(tip.includes("at Asteroid Belt 3"), tip);
  assert.ok(tip.includes("hold due in"), tip);
  // No count beside the name: what the belt has left is not what the wing holds,
  // and a number there would read as a manifest.
  assert.ok(!tip.includes("&times;</b>Veldspar"), tip);
});

test("a belt the observer cannot read falls back to the resource family", async () => {
  // A belt nobody has visited is not seeded by somebody looking at it, so the
  // composition comes back empty. "cutting ore" is the honest line; a gap where
  // the ore name goes would read as a broken hover.
  const map = await bootMap({ overlays: { fleets: true, ships: false }, fleets: [{
    ...FLEETS[1], ore: [], nextTransitionAtMs: NOW + 120_000,
    duty: { anchorID: 40_000_001, anchorName: "Asteroid Belt 3", resourceFamily: "ore", ore: [] },
  }] });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;

  assert.ok(tip.includes("cutting ore at Asteroid Belt 3"), tip);
  assert.ok(!tip.includes("hulls cargo"), tip);
});

test("the hold replaces the duty line the moment there is one", async () => {
  // The same wing one transaction later. The duty line is scaffolding for an
  // empty ledger, not a second row beside a full one.
  const map = await bootMap({ overlays: { fleets: true, ships: false }, fleets: [{
    ...FLEETS[1], duty: { anchorID: 40_000_001, anchorName: "Asteroid Belt 3", resourceFamily: "ore" },
  }] });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;

  assert.ok(tip.includes("<b>500&times;</b>Veldspar"), tip);
  assert.ok(!tip.includes("hold due in"), tip);
  assert.ok(!tip.includes("cutting ore"), tip);
});

test("a fleet that carries nothing gets no cargo line at all", async () => {
  // "Loaded" is not cargo, and a patrol has no hold worth naming. An empty chip
  // row would be a line about nothing in a tooltip read in one second.
  const map = await bootMap({ fleets: [FLEETS[2]], overlays: { fleets: true, ships: false } });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);
  await map.pointer("pointermove", x, y);
  const tip = map.nodes.get("atlastip").innerHTML;

  assert.ok(!tip.includes("hulls cargo"), tip);
  assert.ok(!tip.includes("ISK"), tip);
  assert.ok(tip.includes('<span class="badge '), tip);
});

test("hovering a badge lights that fleet's route, even with the overlay off", async () => {
  // Routes off is a deliberate reduction of clutter for the stage as a whole.
  // A hover is a different thing: one question about one fleet, asked and
  // withdrawn in the time the pointer rests -- so it answers with the one gate
  // path, and the answer leaves when the pointer does.
  const map = await bootMap({ fleets: [FLEETS[0]],
    overlays: { fleets: true, routes: false, ships: false } });
  await map.pick("corp:1000059");
  const routeDashes = () => map.log.calls.filter((call) =>
    call.name === "setLineDash" && call.args[0].join("/") === "6/5").length;
  const [[x, y]] = badgeCentres(map);

  map.reset();
  await map.pointer("pointermove", 4, 4);
  assert.strictEqual(routeDashes(), 0, "a route was drawn with the overlay off and nothing hovered");

  map.reset();
  await map.pointer("pointermove", x, y);
  assert.ok(routeDashes() > 0, "hovering the badge drew no route");

  // And off the badge again it goes, rather than staying up until something
  // else is clicked: a hover that persists is a pin nobody asked for.
  map.reset();
  await map.pointer("pointermove", 4, 4);
  assert.strictEqual(routeDashes(), 0, "the hovered route outlived the hover");
});

test("fleet badges are drawn from the same table the legend replays", async () => {
  const map = await bootMap();
  map.reset();
  await map.pick("corp:1000059");
  assert.strictEqual(map.app.territoryMap.territoryMapFleets, true);

  // The member count is the one piece of text a badge carries, and four is a
  // number nothing else on this stage prints.
  assert.ok(map.log.calls.some((call) => call.name === "fillText" && call.args[0] === "4"),
    "the four-hull expedition's badge was not drawn");
  // A working fleet wears the dashed ring and the remaining route is the 6/5
  // dash; nothing else on the canvas is either. The badge rim itself is solid
  // whether the hulls are on a grid or not -- most of the population is virtual
  // most of the time, and a distinction drawn on nearly every badge is not one.
  const dashes = map.log.calls.filter((call) => call.name === "setLineDash").map((call) => call.args[0].join("/"));
  assert.ok(dashes.includes("2.4/3"), "no working ring: " + [...new Set(dashes)].join(" "));
  assert.ok(!dashes.includes("3/2.2"), "the virtual edge is still being dashed");
  assert.ok(dashes.includes("6/5"), "no remaining route");
  // In the owner's colour, which is its faction's: the first corporation of the
  // Republic gets Minmatar brown untouched, and its siblings get it stepped.
  assert.ok(map.log.colours.has("#8f5a37"), [...map.log.colours].join(" "));

  map.reset();
  await map.toggle("fleets");
  assert.ok(!map.log.calls.some((call) => call.name === "fillText" && call.args[0] === "4"),
    "the badges survived their own toggle");
  assert.ok(!map.log.calls.some((call) => call.name === "setLineDash" && call.args[0].join("/") === "6/5"),
    "the routes survived the fleet toggle");
  // Stars are still drawn: the overlay came off, the map did not.
  assert.ok(map.count("arc") > 0);
});

test("a fleet type the filter hides draws no badge and no route, and comes back when shown", async () => {
  const map = await bootMap({ fleets: [FLEETS[0]] });
  await map.pick("corp:1000059");
  const tm = map.app.territoryMap;
  const kind = tm.normalizeFleet(FLEETS[0], "#fff").kind;
  const badge = () => badgeCentres(map).length > 0;
  const route = () => map.log.calls.some((call) => call.name === "setLineDash" && call.args[0].join("/") === "6/5");

  map.reset();
  await map.kind(kind);
  assert.strictEqual(tm.territoryFleetKindShown(kind), false);
  assert.ok(map.log.calls.length > 0, "hiding a kind did not repaint");
  assert.ok(!badge(), "the hidden kind's badge was drawn");
  assert.ok(!route(), "the hidden kind's route was drawn");

  map.reset();
  await map.kind(kind);
  assert.ok(badge() && route(), "showing the kind again did not bring it back");
});

test("the badge number is the ship count or the fleet's best pilot, never both", async () => {
  // The disc has room for one number. Which of the two it is, is the operator's
  // to say, and the Corner picker beside the layers says which one is showing --
  // a badge reading "4" means something entirely different in the two modes.
  const map = await bootMap();
  const corner = () => map.html("atlaslayers");
  const printed = () => map.log.calls
    .filter((call) => call.name === "fillText").map((call) => call.args[0]);

  map.reset();
  await map.pick("corp:1000059");
  assert.strictEqual(map.app.territoryMap.territoryMapFleetTier, false, "tier is not the default");
  assert.ok(printed().includes("4"), "the four-hull expedition's count was not drawn");
  assert.ok(corner().includes('<option value="count" selected>'), corner());

  map.reset();
  await map.toggle("tier");
  assert.strictEqual(map.app.territoryMap.territoryMapFleetTier, true);
  // A barge wing is second rung whoever is flying it, and the Venture wing is
  // first rung though a specialist is in it -- the fleet, not its best pilot.
  assert.ok(printed().includes("II"), "the barge wing's rung was not drawn: " + printed().join(" "));
  // A fleet of two still gets a rung where it would get no count.
  assert.ok(printed().includes("I"), "the Venture wing's rung was not drawn: " + printed().join(" "));
  assert.ok(!printed().includes("4"), "the ship count is still on the badge");
  assert.ok(corner().includes('<option value="tier" selected>'), corner());

  map.reset();
  await map.toggle("tier");
  assert.ok(printed().includes("4"), "the count did not come back");
});

test("the key folds away, and folding it does not take the map with it", async () => {
  // It is pinned inside the stage and it grows with what is being shown, until
  // it is covering the corner of the cluster it is explaining.
  const map = await bootMap();
  await map.pick("corp:1000059");
  assert.ok(map.html("atlaskey").includes("Show bases"), "the key did not open");

  map.reset();
  await map.key();
  assert.strictEqual(map.app.territoryMap.territoryMapKeyOpen, false);
  const folded = map.html("atlaskey");
  assert.ok(!folded.includes("Show bases"), folded);
  assert.ok(folded.includes('aria-expanded="false"'), "the handle did not come with it");
  assert.ok(folded.includes(">Key<"), "and nothing is left to unfold it by");

  await map.key();
  assert.strictEqual(map.app.territoryMap.territoryMapKeyOpen, true);
  assert.ok(map.html("atlaskey").includes("Show bases"));
});

test("routes can be turned off on their own, and flow replaces them with gate weights", async () => {
  const map = await bootMap();
  await map.pick("corp:1000059");
  const routeDashes = () => map.log.calls.filter((call) =>
    call.name === "setLineDash" && call.args[0].join("/") === "6/5").length;

  map.reset();
  await map.toggle("routes");
  assert.strictEqual(map.app.territoryMap.territoryMapRoutes, false);
  assert.strictEqual(routeDashes(), 0, "the routes survived their own toggle");
  assert.ok(map.log.calls.some((call) => call.name === "fillText" && call.args[0] === "4"),
    "the badges went with the routes");
  await map.toggle("routes");

  map.reset();
  await map.toggle("flow");
  assert.strictEqual(map.app.territoryMap.territoryMapFlow, true);
  // Flow is the one thing drawn in this grey, and it weights every gate the
  // selected fleets use: two fleets share the Star0-Star1-Star2-Star3 run.
  assert.ok(map.log.colours.has("#9fb3c8"), "no flow was drawn");
  assert.strictEqual(routeDashes(), 0, "flow drew the routes it is summing as well");
});

// The strokes and arrowheads the weighted-line painter drew: gate flow at the
// star tiers, region crossings at the cluster tier. Nothing else is this grey.
const flowStrokes = (map) => map.log.calls.filter((call) =>
  call.name === "stroke" && call.strokeStyle === "#9fb3c8");
const flowHeads = (map) => map.log.calls.filter((call) =>
  call.name === "fill" && call.fillStyle === "#9fb3c8");

test("gate flow is thin lines with one arrow each and no numbers; the count is on the hover", async () => {
  // Badges off, so every digit left on the stage would be a gate weight.
  const map = await bootMap({ overlays: { fleets: false, routes: false, flow: true } });
  await map.pick("corp:1000059");
  map.reset();
  await map.fill("territory");

  // Five gates: Star0-1-2-3 carried by two fleets, Star6-7-8 by one.
  const strokes = flowStrokes(map);
  assert.strictEqual(strokes.length, 5, "one line per gate");
  assert.ok(strokes.every((call) => call.lineWidth < 4), "a flow line is not thin: " +
    strokes.map((call) => call.lineWidth).join(" "));
  const widths = new Set(strokes.map((call) => call.lineWidth.toFixed(2)));
  assert.strictEqual(widths.size, 2, "the width did not follow the volume");
  // Every fleet on these gates went the same way, so each carries its one arrow.
  assert.strictEqual(flowHeads(map).length, 5, "not one arrowhead per line");
  const digits = map.log.calls.filter((call) =>
    (call.name === "fillText" || call.name === "strokeText") && /^\d+$/.test(String(call.args[0])));
  assert.deepStrictEqual(digits.map((call) => call.args[0]), [], "a gate weight was printed");

  // The midpoint of Star1-Star2: 28 px from either star, outside a star's reach.
  const view = map.app.atlasView.atlas;
  const [ax, ay] = view.toScreen(SYSTEMS[1][1], SYSTEMS[1][2]);
  const [bx, by] = view.toScreen(SYSTEMS[2][1], SYSTEMS[2][2]);
  await map.pointer("pointermove", (ax + bx) / 2, (ay + by) / 2);
  const tip = map.html("atlastip");
  assert.ok(tip.includes("2 fleets through this gate"), tip);
  assert.ok(tip.includes("Star1") && tip.includes("Star2") && tip.includes("all toward Star2"), tip);

  // On the star itself the star answers, not the line running into it.
  await map.pointer("pointermove", ax, ay);
  assert.ok(!map.html("atlastip").includes("through this gate"), map.html("atlastip"));
});

test("gate flow that splits both ways points the way most went, and balanced flow has no arrow", async () => {
  const back = (row, flightID) => ({ ...row, flightID,
    routeSystemIDs: [...row.routeSystemIDs].reverse(), routeIndex: 0 });
  const map = await bootMap({ fleets: [FLEETS[0], FLEETS[1], back(FLEETS[0], "f-back")],
    overlays: { fleets: false, routes: false, flow: true } });
  await map.pick("corp:1000059");
  map.reset();
  await map.fill("territory");
  // Three gates, each carried twice one way and once the other: still one arrow each.
  assert.strictEqual(flowStrokes(map).length, 3);
  assert.strictEqual(flowHeads(map).length, 3, "a mixed gate lost its dominant arrow");
  const view = map.app.atlasView.atlas;
  const [ax, ay] = view.toScreen(SYSTEMS[1][1], SYSTEMS[1][2]);
  const [bx, by] = view.toScreen(SYSTEMS[2][1], SYSTEMS[2][2]);
  await map.pointer("pointermove", (ax + bx) / 2, (ay + by) / 2);
  assert.ok(map.html("atlastip").includes("2 toward Star2, 1 the other way"), map.html("atlastip"));

  const even = await bootMap({ fleets: [FLEETS[0], back(FLEETS[0], "f-back")],
    overlays: { fleets: false, routes: false, flow: true } });
  await even.pick("corp:1000059");
  even.reset();
  await even.fill("territory");
  assert.strictEqual(flowStrokes(even).length, 3);
  assert.strictEqual(flowHeads(even).length, 0, "a balanced gate drew an arrow");
});

// The flown part's breadcrumbs: one 2.2 px dot per system passed. No other mark
// on this stage is that size.
const breadcrumbs = (map) => map.log.calls.filter((call) => call.name === "arc" && call.args[2] === 2.2);

test("the flown route draws for the hovered fleet only, whatever the route switches say", async () => {
  const map = await bootMap({ fleets: [FLEETS[0]], overlays: { fleets: true, routes: true, ships: false } });
  await map.pick("corp:1000059");
  const [[x, y]] = badgeCentres(map);

  map.reset();
  await map.pointer("pointermove", 4, 4);
  assert.strictEqual(breadcrumbs(map).length, 0, "a flown route was drawn for a fleet nobody asked about");

  // One jump into its route: Star0 flown, so one breadcrumb and the solid line.
  map.reset();
  await map.pointer("pointermove", x, y);
  assert.strictEqual(breadcrumbs(map).length, 1, "hovering drew no flown route");
  assert.ok(map.log.calls.some((call) => call.name === "stroke" && call.lineWidth === 3 &&
    call.strokeStyle === "#8f5a37"), "no flown line in the owner's colour");

  map.reset();
  await map.pointer("pointermove", 4, 4);
  assert.strictEqual(breadcrumbs(map).length, 0, "the flown route outlived the hover");

  // Routes off and flow on change nothing about it: it is the hover's.
  await map.toggle("routes");
  await map.toggle("flow");
  map.reset();
  await map.pointer("pointermove", x, y);
  assert.strictEqual(breadcrumbs(map).length, 1, "the route switches took the hover's flown route");
});

test("the flown route draws for the fleet open in the inspector, at every zoom", async () => {
  // Three jumps in: Star0, Star1 and Star2 flown.
  const system = await bootMap({ fleets: [FLEETS[1]], overlays: { fleets: true, ships: false } });
  await system.pick("corp:1000059");
  await system.app.inspector.openEntity("fleet", "f-site");
  await system.pointer("pointermove", 4, 4);
  system.reset();
  system.app.atlasView.atlas.draw();
  assert.strictEqual(system.app.territoryMap.territoryMapPinnedFleet, "f-site");
  assert.strictEqual(breadcrumbs(system).length, 3, "the open fleet's flown route is not drawn");

  // The cluster tier, where no star is drawn: the flown route still is.
  const cluster = await bootMap({ starmap: TIER_STARMAP, fleets: [FLEETS[1]],
    overlays: { fleets: true, ships: false } });
  await cluster.pick("corp:1000059");
  await cluster.app.inspector.openEntity("fleet", "f-site");
  await cluster.pointer("pointermove", 1, 1);
  assert.ok(cluster.app.atlasView.atlas.alpha.stars < 0.01, "not at the cluster tier");
  cluster.reset();
  cluster.app.atlasView.atlas.draw();
  assert.strictEqual(breadcrumbs(cluster).length, 3, "the flown route left with the stars");
});

test("no constellation bubbles are drawn at the region tier", async () => {
  // One constellation of 49 systems: a bubble would be an arc 91 grid units
  // across, washed in its region's colour.
  const starmap = { ...TIER_STARMAP, constellations: [[20000376, 2600, 5000, 49, 0]],
    constellationLinks: [] };
  const map = await bootMap({ starmap });
  const view = map.app.atlasView.atlas;
  view.camera = { cx: 2600, cy: 5000, scale: 0.19 };
  assert.ok(view.alpha.constellations > 0.01, "the fixture is not at the tier the bubbles were drawn at");
  map.reset();
  view.draw();
  const radius = Math.sqrt(49) * 13 * view.camera.scale;
  assert.ok(!map.log.calls.some((call) => call.name === "arc" && Math.abs(call.args[2] - radius) < 0.01),
    "a constellation bubble was drawn");
});

test("the pips draw only the hulls that are in no fleet", async () => {
  const map = await bootMap();
  await map.pick("corp:1000059");
  await map.toggle("ships");

  // Fleets on: Star1's two undocked hulls are inside the four-hull expedition,
  // Star3's four include the two on site, and Star7's one is in the patrol --
  // so five of the pips are not drawn.
  map.reset();
  await map.fill("territory");
  const withFleets = pipArcs(map);

  map.reset();
  await map.toggle("fleets");
  const without = pipArcs(map);
  assert.ok(without > withFleets,
    `the pips did not subtract the fleet hulls: ${withFleets} with the fleets, ${without} without`);
  assert.strictEqual(without - withFleets, 5);
});

test("at region zoom a fleet coarsens to a chevron rather than going", async () => {
  /* The rule the whole tiering exists for, said about this view's own marks:
     nothing disappears at a zoom boundary, it only gets coarser. A stage fitted
     to a cluster-sized map sits below the marks band, which is the scale where a
     21-pixel badge is wider than the jump it is standing on. */
  const map = await bootMap({ starmap: { ...STARMAP, width: 6000, height: 4000 } });
  await map.pick("corp:1000059");

  map.reset();
  await map.fill("territory");
  assert.ok(!map.texts().includes("4"),
    "a badge and its hull count were drawn at a scale where the badge is wider than a jump");
  const withFleets = map.count("closePath");

  // Three fleets, three chevrons, one closed path each -- so turning the layer
  // off takes exactly three closes with it. Counting them is the only proof
  // available that the fleets coarsened instead of vanishing: a chevron has no
  // text on it and nothing else on this stage is a four-point closed path.
  map.reset();
  await map.toggle("fleets");
  assert.strictEqual(withFleets - map.count("closePath"), 3,
    "the three fleets were not drawn as three chevrons");
});

test("at cluster zoom the bases and fleets land on the tiles, not on the stars", async () => {
  const map = await bootMap({ starmap: TIER_STARMAP });
  map.reset();
  await map.pick("corp:1000059");

  const printed = map.texts();
  assert.ok(printed.includes("Heimatar") && printed.includes("Metropolis"),
    "the tiles are the picture at this zoom, so they are named");
  assert.ok(!printed.includes("Star0"), "and no star is, because none is drawn");

  /* Two fleets standing in Heimatar and one in Metropolis, each tile's count in
     its own corner badge. The two badges are what the five hundred octagons and
     three hundred discs of the system tier become up here -- a count on the
     region, which is the finest thing seventy boxes can carry. */
  const badges = tileBadges(map);
  assert.strictEqual(badges.length, 2, "one badge per tile with fleets in it");
  assert.ok(printed.includes("2") && printed.includes("1"),
    "and each says how many are in there");

  // The line between them, weighted by the two fleets whose route crosses the
  // boundary. The whole point of the tier: a war starting looks like the lines
  // thickening on one side of the map.
  assert.ok(flowStrokes(map).length > 0, "no crossing between the tiles");
  map.reset();
  await map.toggle("fleets");
  assert.strictEqual(tileBadges(map).length, 0, "the badges go with the layer");
  assert.strictEqual(flowStrokes(map).length, 0, "and so does the crossing");
});

test("a crossing is a thin line with one arrow and no number; the count is on the hover", async () => {
  const map = await bootMap({ starmap: TIER_STARMAP });
  map.reset();
  await map.pick("corp:1000059");
  const strokes = flowStrokes(map);
  assert.strictEqual(strokes.length, 1, "one line for the one boundary crossed");
  assert.ok(strokes[0].lineWidth < 4, "the crossing is not thin: " + strokes[0].lineWidth);
  assert.strictEqual(flowHeads(map).length, 1, "not one arrow for the one direction");
  assert.strictEqual(map.count("strokeText"), 0, "a crossing count was printed");

  // Its midpoint is between the two tiles, which is where the hover finds it.
  // The stroke follows its own moveTo and lineTo.
  const at = map.log.calls.indexOf(strokes[0]);
  const [ax, ay] = map.log.calls[at - 2].args;
  const [bx, by] = map.log.calls[at - 1].args;
  await map.pointer("pointermove", (ax + bx) / 2, (ay + by) / 2);
  const tip = map.html("atlastip");
  assert.ok(tip.includes("2 fleets crossing here"), tip);
  assert.ok(tip.includes("Heimatar") && tip.includes("Metropolis"), tip);
});

test("the crossing arrows answer to the route toggles, not to the fleet one", async () => {
  // The arrow is what a route becomes up here, so turning the paths off has to
  // take it with them: a weighted arrow between two tiles on a stage whose Flow
  // switch is off is the flow layer drawing itself anyway.
  const map = await bootMap({ starmap: TIER_STARMAP });
  await map.pick("corp:1000059");
  const weights = () => flowStrokes(map).length;

  map.reset();
  await map.toggle("routes");
  assert.strictEqual(weights(), 0, "the arrows outlived both path layers");
  assert.strictEqual(tileBadges(map).length, 2, "the fleets went with the routes");

  // Flow alone brings them back, because the weighted arrow is what flow means.
  map.reset();
  await map.toggle("flow");
  assert.ok(weights() > 0, "flow drew no crossings");
});

test("a tile says what is standing in the region, and its badge is a door into it", async () => {
  const map = await bootMap({ starmap: TIER_STARMAP });
  await map.pick("corp:1000059");
  const [bx, by] = tileBadges(map)[0];

  // The badge sits on the box's top-right corner, so its centre is the tile's
  // and the tile takes the hover -- which is right, because the region is the
  // larger answer and the badge is one line of it.
  await map.pointer("pointermove", bx, by);
  let tip = map.html("atlastip");
  assert.match(tip, /Heimatar/, "the tooltip is about the region");
  assert.match(tip, /2 bases/, "which has two of this corporation's bases in it");
  assert.match(tip, /headquarters is in here/, "one of them its seat");
  assert.match(tip, /2 fleets/, "and two of its fleets standing in it");
  // Four hulls in the expedition and three in the patrol. Counted as well as
  // the fleets, because "two fleets" is the one number that hides whether the
  // region is holding a pair of scouts or a pair of battle groups.
  assert.match(tip, /7 hulls/, "counted in hulls as well");
  assert.match(tip, /Six Kin Development/, "and attributed to whoever owns them");

  // The overhang is the badge's own, and it answers for the region rather than
  // for nothing: half a mark that is not clickable is a mark that misleads.
  await map.pointer("pointermove", bx + 6, by - 6);
  tip = map.html("atlastip");
  assert.match(tip, /Heimatar/, "the part outside the box still names the region");
  assert.match(tip, /click to zoom in/, "and says what clicking it does");

  const before = map.app.territoryMap;
  await map.pointer("pointerdown", bx + 6, by - 6);
  await map.pointer("pointerup", bx + 6, by - 6);
  assert.strictEqual(before.territoryMapPinnedFleet, "",
    "clicking a count of two fleets picks neither of them");
});

test("every fill and every toggle paints without throwing", async () => {
  // The blunt one, and the reason this file exists. A painter that throws does
  // so inside a requestAnimationFrame callback, where nothing on the page is
  // watching and the only symptom is a stage that stopped updating.
  const map = await bootMap();
  const combinations = [
    ["corp:1000059", "territory"],
    ["corp:1000107", "territory"],
    ["faction:500002", "territory"],
    ["faction:500002", "activity"],
    ["faction:500002", "ships"],
    ["factions:all", "territory"],
    ["factions:all", "activity"],
    ["none", "territory"],
    ["none", "activity"],
  ];
  for (const [pick, fill] of combinations) {
    await map.pick(pick);
    await map.fill(fill);
    for (const mode of ["all", "none", "bases"]) {
      map.reset();
      await map.namesMode(mode);
      assert.ok(map.log.calls.length > 0, `${pick} / ${fill} painted nothing with names "${mode}"`);
    }
  }
});

test("a faction draws one combined territory, lighter over the ground it only spans", async () => {
  const map = await bootMap();
  const claimFills = () =>
    map.log.calls.filter(call => call.name === "fill" && call.args[0] === "evenodd");

  await map.pick("corp:1000059");
  map.reset();
  await map.fill("territory");
  const one = claimFills();
  // One operating area per base, and every one of them at the same weight: a
  // corporation may work every system inside its own outline, so there is no
  // lighter half to draw.
  assert.strictEqual(one.length, 2, `a corporation should draw one layer per base: ${one.length}`);
  assert.strictEqual(new Set(one.map(call => call.alpha)).size, 1,
    "a base's operating area was drawn at two weights");

  await map.pick("faction:500002");
  map.reset();
  await map.fill("territory");
  const many = claimFills();
  // Two layers for the whole empire however many corporations are in it: the
  // territory, and the claimed ground drawn again on top of it.
  assert.strictEqual(many.length, 2, `a faction should draw two territory layers: ${many.length}`);
  assert.ok(many[0].alpha < many[1].alpha,
    `the ground the empire only spans is not lighter than the ground it claims: ` +
    `${many[0].alpha} vs ${many[1].alpha}`);
  // And the neutral depth ramp is not used, because depth is a question about
  // which corporations overlap and a faction is drawn as one owner.
  assert.ok(!map.log.colours.has("#6f86a0"), "corporation overlap shading leaked into the faction view");
});

// A pirate as the placement reports it: a pocket of nullsec it holds, and the
// lowsec its bases deploy into, which is most of the lattice. Drawing the second
// as a claim is what gave the Cartel a country the size of the Republic's.
const PIRATE_TERRITORY = {
  ...TERRITORY,
  territories: [
    ...TERRITORY.territories,
    {
      corporationID: 1000127, corporationName: "Guristas",
      factionID: 500010, factionName: "Guristas Pirates", pirateFactionKey: "guristas",
      registeredHQStationID: 9, operationalHQStationID: 9,
      registeredHQStationName: "Star18 I", registeredHQSystemID: idOf(18),
      headquartersReason: "Staging out of the home region",
      headquartersDisagree: false, rejected: [],
      pirateTerritory: {
        corridorID: "guristas-lonetrek", homeRegionIDs: [10000015],
        claimedSystemIDs: [18, 19].map(idOf),
        huntingSystemIDs: [1, 2, 3].map(idOf),
      },
      bases: [{
        kind: "headquarters", stationID: 9, stationName: "Star18 I", systemID: idOf(18),
        systemName: "Star18", security: -0.2, permission: "owned", hosted: false,
        operatingSystemIDs: [1, 2, 3, 18, 19].map(idOf),
        supportPath: [], supplyStatus: null, reason: "3 lowsec deployment routes",
      }],
    },
  ],
  territoryCount: 5,
};

test("a pirate's lowsec is drawn as a hunting ground, not as a claim", async () => {
  const map = await bootMap({ territory: PIRATE_TERRITORY });
  const dashed = () => map.log.calls.some((call) =>
    call.name === "setLineDash" && call.args[0].join("/") === "5/4");

  map.reset();
  await map.pick("corp:1000127");
  // The hunting ground is the one shape on this stage that is not a claim, and
  // it is told apart by two things at once: a colour no faction owns and a
  // dashed edge nothing else on the claim layer uses.
  assert.ok(map.log.colours.has("#c05c84"),
    "the hunting ground was not drawn: " + [...map.log.colours].join(" "));
  assert.ok(dashed(), "the hunting ground was drawn as solid ground");

  // On the all-factions view it is not drawn at all: that stage is one border
  // per empire, and a second shape per pirate over the top of them is the
  // clutter the view exists to avoid.
  map.reset();
  await map.pick("factions:all");
  assert.ok(!map.log.colours.has("#c05c84"),
    "the hunting ground leaked into the all-factions view");
  assert.ok(!dashed(), "the hunting dash leaked into the all-factions view");
  // And the empire is still there in its own colour, drawn from its claim.
  assert.ok(map.log.colours.has("#e07b2a"), [...map.log.colours].join(" "));
});

test("a headquarters wears its faction's crest, an outpost its trade", async () => {
  const map = await bootMap({ territory: PIRATE_TERRITORY });
  map.reset();
  await map.pick("corp:1000127");
  // The Guristas crest is a horned head with two eyes, and the two eyes are
  // the part nothing else on this stage draws at that radius: the badge plate
  // is an octagon of straight edges, so a pair of small filled arcs inside one
  // is the crest and nothing else.
  const eyes = map.log.calls.filter((call) => call.name === "arc" &&
    Math.abs(call.args[2] - 9.4 * 0.58 * 0.17) < 0.01);
  assert.strictEqual(eyes.length, 2, "the Guristas headquarters did not wear the Guristas crest");

  // The mining outpost and the mining fleet both wear ORE's mark, from one
  // table: a rounded plate with a core in the middle of it. The core is a dot
  // at 0.27 of the icon scale, which the three lumps of rock it replaced never
  // drew.
  const other = await bootMap();
  other.reset();
  await other.pick("corp:1000059");
  const cores = other.log.calls.filter((call) => call.name === "arc" &&
    Math.abs(call.args[2] - 9.4 * 0.58 * 0.27) < 0.01);
  assert.ok(cores.length > 0, "the mining outpost did not wear ORE's mark");
});

test("all factions draws one border per empire, each in its own colour", async () => {
  const map = await bootMap();
  const claimFills = () =>
    map.log.calls.filter(call => call.name === "fill" && call.args[0] === "evenodd");

  await map.pick("factions:all");
  map.reset();
  await map.fill("territory");
  // Two layers per empire -- the territory and the claimed ground on top of it --
  // and two empires in the fixture.
  assert.strictEqual(claimFills().length, 4,
    `two factions should draw two layers each: ${claimFills().length}`);
  // The two borders are told apart by colour and nothing else, so they cannot
  // share one -- and the colour is the faction's own rather than its place in a
  // list: Minmatar brown and Amarr gold, whichever order the payload arrives in.
  assert.ok(map.log.colours.has("#8f5a37") && map.log.colours.has("#c9a227"),
    "the two factions were not drawn in their own colours: " + [...map.log.colours].join(" "));
  assert.ok(!map.log.colours.has("#6f86a0"),
    "corporation overlap shading leaked into the all-factions view");
});

test("all factions reads the fleets in one walk and no pips at all", async () => {
  // The pips walk the server's population once per corporation and this view is
  // every placed corporation in the world, so they stay off. The fleets have a
  // whole-cluster route, so every empire's fleets cost one walk and are drawn.
  const map = await bootMap({ overlays: { ships: true, fleets: true } });
  const pips = () => map.asked.filter(url => url.startsWith("api/pilots/systems"));
  const fleets = () => map.asked.filter(url => url.startsWith("api/fleets"));

  map.asked.length = 0;
  await map.pick("factions:all");
  assert.deepStrictEqual(pips(), [], "the all-factions view walked the population per corporation");
  assert.deepStrictEqual(fleets(), ["api/fleets?all=1"],
    "the all-factions view did not read the cluster's fleets in one request");

  // The control: with the same overlays on, one faction reads both -- so the
  // empty pip list above is this view's rule and not a broken harness.
  map.asked.length = 0;
  await map.pick("faction:500002");
  assert.ok(pips().length > 0, "a single faction stopped reading the population");
  assert.ok(fleets().every(url => url.startsWith("api/fleets?corp=")),
    "a single faction asked for the whole cluster's fleets: " + fleets().join(" "));
});

test("all factions draws the fleets on the borders, in the faction's own colour", async () => {
  // Republic Security Services is the second Minmatar corporation in the
  // payload, so its own shade is a step off the empire's -- which is what makes
  // this readable: on the all-factions view the badge wears the faction colour
  // itself, because the border it is standing on is the only key the picture has.
  const map = await bootMap({
    fleets: [{ ...FLEETS[0], flightID: "f-rss", homeCorporationID: 1000107,
      homeCorporationName: "Republic Security Services" }],
    overlays: { fleets: true, ships: false },
  });
  // The count disc in the badge's corner is the one mark filled in the owner's
  // colour and nothing else's -- the claim under it is a faction colour too.
  const countColours = () => map.log.calls
    .filter(call => call.name === "arc" && call.args[2] === 5.6)
    .map(call => call.fillStyle);

  map.reset();
  await map.pick("factions:all");
  assert.strictEqual(badgeCentres(map).length, 1, "the all-factions view drew no fleet badge");
  assert.deepStrictEqual(countColours(), ["#8f5a37"],
    "the badge did not wear the Minmatar border colour: " + countColours().join(" "));

  // The control: picking that one corporation draws the same fleet in the
  // corporation's stepped shade, so the colour above is this view's rule.
  map.reset();
  await map.pick("corp:1000107");
  assert.strictEqual(badgeCentres(map).length, 1, "the corporation view lost its fleet badge");
  assert.ok(!countColours().includes("#8f5a37"),
    "a corporation's fleet was drawn in the undifferentiated faction colour");
});

test("names can be turned off entirely, base names included", async () => {
  const map = await bootMap();
  await map.pick("faction:500002");
  const drew = (name) => map.log.calls.some(call => call.name === "fillText" && call.args[0] === name);

  map.reset();
  await map.namesMode("bases");
  assert.ok(drew("Star0"), "a base system went unnamed in the default mode");
  assert.ok(!drew("Star1"), "a system with no base was named in the bases-only mode");

  map.reset();
  await map.namesMode("all");
  assert.ok(drew("Star0") && drew("Star1"), "every-system names missed a system");

  map.reset();
  await map.namesMode("none");
  assert.ok(!drew("Star0") && !drew("Star1"),
    "a name survived the mode that turns them all off");
});

test("hiding headquarters removes their markers and base labels", async () => {
  const map = await bootMap();
  await map.pick("faction:500002");
  await map.toggle("ships");
  map.reset();
  await map.base("headquarters");
  assert.ok(!map.log.colours.has("#ffffff"));
  assert.ok(!map.log.calls.some(call => call.name === "fillText" && call.args[0] === "Star0"));
  map.reset();
  await map.base("headquarters");
  assert.ok(map.log.colours.has("#ffffff"));
  assert.ok(map.log.calls.some(call => call.name === "fillText" && call.args[0] === "Star0"));
});

test("mining outposts use their own colour and can be hidden independently", async () => {
  const map = await bootMap();
  await map.pick("faction:500002");
  await map.toggle("ships");
  map.reset();
  await map.fill("territory");
  assert.ok(map.log.colours.has("#8fce5a"));
  map.reset();
  await map.base("mining");
  assert.ok(!map.log.colours.has("#8fce5a"));
  assert.ok(map.log.colours.has("#ffffff"), "headquarters remain visible");
});

test("activity system colours paint with the density ramp and restore security", async () => {
  const map = await bootMap();
  map.reset();
  await map.colour("miner");
  assert.ok(!map.log.colours.has("#2e5c42"));
  map.reset();
  await map.colour("sec");
  assert.ok(map.log.colours.has("#2e5c42"));
});

test("the gate graph answers with a route, never with a straight line", async () => {
  // What the faction view's necks are routed along. The fixture gates each
  // row of six and leaves the rows unconnected, so this also covers the case
  // where there is no route at all -- which is when the neck falls back to
  // the nearest pair on the layout rather than leaving the empire in pieces.
  const map = await bootMap();
  // Joined rather than compared as arrays: the module is evaluated in a vm
  // realm, so its arrays are not reference-equal to this file's Array.
  const route = (from, to) => (map.app.map.mapGatePath(from, to) || []).join(",");
  assert.strictEqual(route([idOf(0)], [idOf(5)]), [0, 1, 2, 3, 4, 5].map(idOf).join(","));
  assert.strictEqual(map.app.map.mapGatePath([idOf(0)], [idOf(6)]), null,
    "a route was invented across stars with no gate between them");
  // Nearest target wins, which is what makes the neck the shortest join.
  assert.strictEqual(route([idOf(2)], [idOf(0), idOf(3)]), [idOf(2), idOf(3)].join(","));
});

test("a faction whose claim is in pieces still draws as one empire", async () => {
  // The complaint this view was changed for: an empire's territory read as a
  // scatter of unrelated blobs -- an ant nest rather than a country. The parts
  // are joined along the gate route between them, so the outline is one region
  // however many pieces the claim itself arrives in.
  const map = await bootMap();
  await map.pick("faction:500002");
  map.reset();
  await map.fill("territory");

  const [territory, core] = filledRings(map);
  assert.ok(territory !== undefined, "the faction territory was not filled at all");
  assert.strictEqual(territory, 1,
    `the faction's detached base was left as its own blob: ${territory} rings`);

  // The claimed half, drawn again on top, is *not* one region -- which is the
  // whole point of the pair. The border says the empire is one country; the
  // darker fill inside it says which of that country it may actually work.
  assert.ok(core !== undefined, "the claimed ground was not drawn over the territory");
  assert.ok(core > 1,
    "the claimed ground was drawn as one region, so the join was claimed as well");

  // Every claimed star is still drawn at full brightness inside the outline,
  // which is what says the join added ground to the picture and not to the claim.
  assert.ok(map.count("arc") > 0);
});

test("a pocket the claim surrounds is inside the territory but outside the claim", async () => {
  // The other half of the ant nest: a border drawn at the claim's own width
  // walks into every bay and pocket the claim leaves and back out again. A
  // system with claimed ground all the way round it is inside the country
  // whoever may work it, so the wider border closes over it -- and the claimed
  // layer drawn on top still has the hole, which is what keeps the picture from
  // saying the system was claimed.
  const map = await bootMap({ territory: RING_TERRITORY });
  await map.pick("faction:500002");
  map.reset();
  await map.fill("territory");

  const [territory, core] = filledRings(map);
  assert.ok(core !== undefined, "the claimed ground was not drawn over the territory");
  assert.strictEqual(territory, 1,
    "the territory kept a hole where the claim rings a system it does not hold");
  assert.strictEqual(core, 2,
    "the claimed ground lost its hole, so the pocket was drawn as claimed");
});

test("a gate the layout draws long is still joined across, not left with a hole", async () => {
  // The bug the first attempt at this shipped. The join is the systems along
  // the gate route, and placing one kernel per system silently assumes every
  // gate is a lattice step. Most are; the ones between an empire's own
  // constellations are not, and those are exactly the gates a faction's
  // detached pieces are joined across -- so the empire came back in pieces
  // anyway, with the holes in the middle of every join.
  const map = await bootMap({ starmap: PIPE_STARMAP, territory: PIPE_TERRITORY });
  await map.pick("faction:500002");
  map.reset();
  await map.fill("territory");

  const [territory, core] = filledRings(map);
  assert.strictEqual(territory, 1,
    `the territory came apart across a long gate: ${territory} rings`);
  // The two ends are both claimed and both too far apart to merge on their
  // own, so the claimed layer is still two -- which is what proves the one
  // region above came from the join rather than from the kernels overlapping.
  assert.strictEqual(core, 2, `the two ends merged without the join: ${core} rings`);
});

test("leaving the view stops the painter", async () => {
  // The stage keeps its markup when the view is left, and a painter that kept
  // running against a hidden zero-height stage would be burning a frame every
  // poll for a picture nobody is looking at.
  const map = await bootMap();
  await map.pick("corp:1000059");
  await map.view("areas");

  map.reset();
  // The territory read is Conflict's hunts card now; reading it must not repaint the Atlas.
  await map.app.hunts.pollHunts();
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(map.log.calls.length, 0, "the hidden map was still being painted");
});

// ---- the lowsec ore overlay ------------------------------------------------

test("the ore overlay draws nothing until it is asked for, and asks the server once", async () => {
  const map = await bootMap();
  await map.pick("corp:1000059");

  assert.ok(!map.asked.some((url) => String(url).startsWith("api/territory/resources")),
    "the bands were fetched for an overlay nobody turned on");
  map.reset();
  assert.ok(!map.log.colours.has("#e8b74a"), "the rich band was drawn with the overlay off");

  await map.toggle("ore");
  map.reset();
  await map.app.atlas.pollAtlas();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(map.log.colours.has("#e8b74a"), "the rich band was not drawn after the toggle");

  // Static, so a second look costs nothing: the bands are a property of the star
  // map and the corridor policy, and re-reading them on every toggle would be a
  // request per click for an answer that cannot have changed.
  const before = map.asked.filter((url) => String(url).startsWith("api/territory/resources")).length;
  assert.strictEqual(before, 1, `the bands were fetched ${before} times`);
  await map.toggle("ore");
  await map.toggle("ore");
  const after = map.asked.filter((url) => String(url).startsWith("api/territory/resources")).length;
  assert.strictEqual(after, 1, `toggling re-fetched the static bands: ${after} reads`);
});

test("all four ore bands are drawn, and enriched lowsec is drawn stronger", async () => {
  // The grading is the overlay's whole argument. Fifty-three gold rings alone
  // say "somebody marked fifty-three stars"; the same rings against the rest of
  // lowsec say "these, out of all the lowsec there is".
  const map = await bootMap();
  await map.pick("corp:1000059");
  await map.toggle("ore");
  map.reset();
  await map.app.atlas.pollAtlas();
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(map.log.colours.has("#e8b74a"), "the corridor band was not drawn");
  assert.ok(map.log.colours.has("#6f7f8c"), "ordinary lowsec was not drawn, so there is no contrast");
  const strokes = (colour) => map.log.calls.filter((call) =>
    call.name === "stroke" && String(call.strokeStyle).toLowerCase() === colour);
  const rich = strokes("#e8b74a");
  const plain = strokes("#6f7f8c");
  assert.strictEqual(rich.length, 3, `expected three corridor rings, drew ${rich.length}`);
  assert.strictEqual(plain.length, 3, `expected three ordinary rings, drew ${plain.length}`);
  assert.equal(strokes("#8bbfa1").length, 3, "highsec geology is visible");
  assert.equal(strokes("#b998d7").length, 3, "nullsec geology is visible");
  assert.ok(Math.max(...plain.map((call) => call.alpha)) < Math.max(...rich.map((call) => call.alpha)),
    "ordinary lowsec was drawn as strongly as the corridor band");
});

test("the key names each approved moon band and identifies potential deposits", async () => {
  const map = await bootMap();
  await map.pick("corp:1000059");
  await map.toggle("ore");
  await new Promise((resolve) => setImmediate(resolve));

  const key = map.html("atlaskey");
  assert.ok(key.includes("Ore and moon geology"), "the key said nothing about the overlay that is on");
  for (const tiers of ["R4/R8", "R64", "R16/R32"]) assert.ok(key.includes(tiers + " moon ore"), key);
  assert.ok(key.includes("Potential belt deposits; current ore is not surveyed"), key);

  await map.toggle("ore");
  assert.ok(!map.html("atlaskey").includes("Ore and moon geology"),
    "the key kept explaining an overlay that is off");
});

test("moon geology tooltips show the combined cap and online renewal without claiming a current survey", async () => {
  const map = await bootMap();
  await map.pick("corp:1000059"); await map.toggle("ore");
  // The map formats the cap in the host locale (8 000 in en-ZA), so the expectation does too.
  for (const [index, tiers, cap] of [[0, "R4/R8", (8000).toLocaleString()], [1, "R64", (4000).toLocaleString()],
    [2, "R16/R32", (8000).toLocaleString()]]) {
    const [x, y] = projectedStar(map, index);
    await map.pointer("pointermove", x, y);
    const tip = map.nodes.get("atlastip").innerHTML;
    assert.ok(tip.includes(tiers + " moon ore"), tip);
    // moonBeltPolicy.PRESENCE 0.3 (owner moon ore x3, 28 Nov).
    assert.ok(tip.includes("30% of eligible belts, up to 2 rocks / " + cap), tip);
    assert.ok(tip.includes("24 hours of real time after depletion, server off or on; current deposits are not surveyed"), tip);
  }
});

// ---- marker styles ---------------------------------------------------------
//
// Three styles, and the thing worth covering is which picture each one puts on
// a badge -- not how it looks, which no assertion can reach. The fleet fixture
// is already exactly the right shape for it: `f-out` is a barge wing whose
// members carry type IDs, and the other two came down without any, which is the
// normal case for a fleet the SDE join missed and the case that decides whether
// "ship art" degrades or draws nothing.
//
// Every case here asks for its style twice. The first frame in a new style is
// the one that starts the decodes and draws the fallback; the art is in hand
// only on a later frame, and asking again is how this file spells "a later
// frame" without reaching past the controls a hand would use.

// The window icons the map asks for, as `/api/art` would list them.
const WINDOW_CHROME = ["corporation", "miningledger", "industry", "concord",
  "fleet", "securitystatus", "orehold", "cargo", "criminal", "stop", "other"]
  .map((name) => "windowicons/" + name);
const withArt = { art: { available: true, chrome: WINDOW_CHROME }, images: true };

// A map showing the mining corporation, settled into `style`, with the log
// cleared and one more frame drawn -- so what is in the log is one frame of
// that style with its art decoded.
async function styled(style, options = withArt) {
  const map = await bootMap(options);
  await map.pick("corp:1000059");
  if (style !== "glyph") await map.icons(style);
  map.reset();
  await map.icons(style);
  return map;
}

test("the marker style picker is offered only when there is client art to switch to", async () => {
  const on = await bootMap(withArt);
  assert.ok(on.html("atlaslayers").includes('id="atlasicons"'),
    "the picker is missing from a panel that has the art it switches between");

  const off = await bootMap({ art: { available: false, chrome: [] } });
  assert.ok(!off.html("atlaslayers").includes('id="atlasicons"'),
    "a panel with no client cache offered a picker whose every choice draws the same glyphs");
});

test("glyphs are the default, and they draw no art at all", async () => {
  const map = await styled("glyph");

  assert.strictEqual(map.app.territoryMap.territoryMapIcons, "glyph",
    "the map did not open on the drawn glyphs");
  assert.ok(map.count("stroke") > 0, "no frame was drawn to check");
  assert.deepStrictEqual(map.images(), [],
    "the default style reached for the client's art");
});

test("ship art draws the fleet's own lead hull, and falls back to a window icon without one", async () => {
  const map = await styled("hull");
  const drawn = map.images();

  // The barge wing's lead hull is the Retriever, which is first in `members`
  // and therefore first out of `hullGroups` -- catalogue order, not count.
  assert.ok(drawn.includes("icon/17478"),
    `the barge wing did not wear its Retriever: ${drawn.join(", ")}`);
  assert.ok(!drawn.includes("icon/17480"),
    "the wing wore the Procurer its lead flies rather than the hull the wing is");
  // The Ventures and the patrol came down with no type IDs at all. There is no
  // hull to draw, so they take the window icon rather than going blank.
  assert.ok(drawn.some((url) => url.includes("orehold")),
    `the type-less mining wing drew no fallback: ${drawn.join(", ")}`);
  assert.ok(drawn.some((url) => url.includes("securitystatus")),
    `the type-less patrol drew no fallback: ${drawn.join(", ")}`);
});

test("a hull fills its badge behind a clip, and a window icon is inset in one", async () => {
  const map = await styled("hull");
  const widthOf = (match) => {
    const call = map.log.calls.find((entry) => entry.name === "drawImage" &&
      String(entry.args[0]).includes(match));
    return call ? call.args[3] : 0;
  };

  // A ship icon is a render on its own opaque square. Inset, its background is
  // a visible box inside the badge; filled and clipped, it is the badge.
  assert.ok(map.count("clip") > 0, "the hull art was drawn without being clipped to its badge");
  assert.ok(widthOf("icon/17478") > widthOf("orehold"),
    "the hull was drawn no bigger than the inset window icon beside it");
});

test("the EVE UI style puts window icons on the outposts as well as the fleets", async () => {
  const map = await styled("eveui");
  const drawn = map.images();

  assert.ok(drawn.some((url) => url.includes("corporation")),
    `the headquarters wore no window icon: ${drawn.join(", ")}`);
  assert.ok(drawn.some((url) => url.includes("miningledger")),
    `the mining outpost wore no window icon: ${drawn.join(", ")}`);
  // The outpost keeps the ledger and the wing it sent carries the ore, so a
  // mining system draws two marks rather than one picture twice.
  assert.ok(drawn.some((url) => url.includes("orehold")),
    `the mining fleet wore the outpost's own icon: ${drawn.join(", ")}`);
  assert.ok(!drawn.some((url) => url.startsWith("icon/")),
    "the UI style reached for a ship render");
});

test("ship art draws a bigger fleet badge than the glyphs do", async () => {
  const plain = await styled("glyph");
  const radii = (map) => map.log.calls.filter((call) => call.name === "arc")
    .map((call) => call.args[2]);
  const art = await styled("hull");

  // Compared rather than pinned: which pixel radius reads best is tuning, and
  // "the art style draws a marker you can see the art in" is the rule.
  assert.ok(Math.max(...radii(art)) > Math.max(...radii(plain)),
    "switching to ship art left the badges the size the glyphs were drawn at");
});

test("a cache that is missing the window icons draws the glyphs rather than nothing", async () => {
  // An older icons.json, built before the map asked for any of them. Every
  // lookup misses, and a miss is the vector fallback -- the same answer a panel
  // with no client cache at all gets.
  const map = await styled("eveui", { art: { available: true, chrome: [] }, images: true });

  assert.deepStrictEqual(map.images(), [],
    "a style whose art is not in the cache drew something it could not have had");
  assert.ok(map.count("stroke") > 0, "the fallback drew no glyphs either");
});
