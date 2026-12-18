"use strict";
/**
 * The Population workspace, mounted as the browser runs it.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelPopulation.test.js
 *
 * Population took the Pilots tab's table and grew three more views beside it:
 * Fleets, Corporations and Workforce (the Manufacturer rows that used to hide
 * behind the Pilots tab's Role picker). The cases pin what each view asks the
 * server for -- filters before the cap, one route per view, a histogram that
 * does not re-walk the population on every poll -- and what it says when the
 * half it reads is down.
 */

const test = require("node:test");
const assert = require("node:assert");

const { clickMention, createFakeDocument, createFakeLocation, createFakeStorage, mountModules } =
  require("./panelDom.js");

const PEROLD = 30_002_659;
const JITA = 30_000_142;
const AMAMAKE = 30_002_510;
const CORP = 1_000_001;

const MAP = {
  systems: [
    [PEROLD, 100, 100, 0.3, 10000033, 20000376, "Perold"],
    [JITA, 156, 100, 0.9, 10000002, 20000020, "Jita"],
    [AMAMAKE, 212, 100, 0.4, 10000033, 20000376, "Amamake"],
  ],
  edges: [[0, 1], [1, 2]],
  regions: [[10000033, 150, 100, 2, "Heimatar"], [10000002, 156, 100, 1, "The Forge"]],
  counts: { systemsOnMap: 3, jumps: 2 },
  namesLoaded: true,
};

const PILOTS = {
  online: true,
  available: true,
  serverTime: 1_700_000_000_000,
  scanned: 5000,
  matched: 1,
  page: 0,
  pageSize: 100,
  pages: 1,
  facets: { roles: ["Manufacturer", "miner"], corporations: ["Guristas Production"], hullGroups: ["Mining Barge"] },
  pilots: [{
    actorID: "a-1", name: "Aiko Tan", role: "miner", corporationID: CORP, corporationName: "Guristas Production",
    shipLabel: "Retriever", shipGroupName: "Mining Barge", systemID: PEROLD, systemName: "Perold", security: 0.3,
    flightID: "f-miner", assignment: "mining", phase: "duty", materialized: false,
    physics: { source: "fitted", cargoM3: 450, alignSeconds: 9.8, warpAU: 3, specialHoldM3: 27_500 },
  }],
};

const MANUFACTURERS = {
  online: true,
  available: true,
  serverTime: 1_700_000_000_000,
  scanned: 1457,
  matched: 1,
  page: 0,
  pageSize: 100,
  pages: 1,
  authoritativeCount: 1457,
  projectionScanned: 1460,
  pendingMigration: 3,
  facets: {
    roles: ["Manufacturer"],
    corporations: ["Ishukone"],
    hullGroups: [],
    activities: ["idle"],
  },
  pilots: [{
    actorID: "industry-2126000001",
    pilotID: 2_126_000_001,
    name: "Alden B. Chen",
    role: "Manufacturer",
    career: "manufacturer",
    corporationID: 1_000_019,
    corporationName: "Ishukone",
    stationID: 60_003_760,
    stationName: "Malkalen V - Moon 3",
    systemID: 30_000_142,
    systemName: "Malkalen",
    security: 0.9,
    manufacturingSlots: 6,
    scienceSlots: 7,
    researchProjectSlots: 2,
    skillTier: "competent",
    researchProfile: {
      policyRevision: 2,
      scope: "specialised",
      heritage: "caldari",
      activitySkillLevel: 2,
    },
    activity: "idle",
    busy: false,
    jobs: [],
  }],
};

const SYSTEMS = {
  online: true,
  available: true,
  matched: 9,
  systems: [
    { systemID: PEROLD, pilots: 6, inSpace: 3, materialized: 1, docked: 3 },
    { systemID: AMAMAKE, pilots: 2, inSpace: 1, materialized: 0, docked: 1 },
    { systemID: JITA, pilots: 1, inSpace: 1, materialized: 0, docked: 0 },
  ],
};

const FLEETS = {
  online: true,
  available: true,
  fleets: [
    {
      flightID: "f-miner", family: "miner", phase: "duty", activity: "mining",
      homeCorporationID: CORP, homeCorporationName: "Guristas Production",
      currentSystemID: PEROLD, routeSystemIDs: [], pilotCount: 4, members: [],
    },
    {
      flightID: "f-haul", family: "hauler", phase: "travel", activity: "freight",
      homeCorporationID: 1_000_035, homeCorporationName: "Caldari Provisions",
      currentSystemID: JITA, destinationSystemID: AMAMAKE, routeSystemIDs: [JITA, AMAMAKE],
      pilotCount: 1, members: [], cargo: { valueISK: 2_500_000_000, items: [] },
    },
    {
      flightID: "f-small", family: "hauler", phase: "travel", activity: "freight",
      homeCorporationID: 1_000_035, homeCorporationName: "Caldari Provisions",
      currentSystemID: PEROLD, routeSystemIDs: [], pilotCount: 1, members: [],
      cargo: { valueISK: 40_000_000, items: [] },
    },
  ],
};

const INDUSTRY = {
  online: true,
  running: false,
  source: "snapshot",
  snapshot: { ageMs: 42_000, stale: false },
  corporations: [{
    corporationID: CORP,
    corporationName: "Guristas Production",
    hqSystemID: PEROLD,
    hqSystemName: "Perold",
    stationCount: 3,
    activeJobs: 2,
    stalledJobs: 1,
    jobsBuiltLastDay: 4,
    unitsBuiltLastDay: 12,
    materials: { fillPercent: 81 },
    replacement: { coveragePercent: 90, pilots: 40, withGaps: 4 },
    losses: null,
  }],
};

async function bootPopulation({ storage = createFakeStorage(), pilots = () => PILOTS,
  manufacturers = MANUFACTURERS, hash = "" } = {}) {
  const { document, nodes, listeners } = createFakeDocument();
  const location = createFakeLocation(hash);
  const requests = [];
  const context = {
    console, Date, Math, JSON, URL, URLSearchParams,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 1, addEventListener() {}, location },
    location,
    localStorage: storage,
    navigator: { userAgent: "node" },
    async fetch(url) {
      const text = String(url);
      requests.push(text);
      const route = text.split("?", 1)[0];
      const query = new URLSearchParams(text.split("?")[1] || "");
      const body = route === "api/pilots"
        ? (query.get("role") === "Manufacturer" ? manufacturers : pilots(query))
        : route === "api/pilots/systems" ? SYSTEMS
          : route === "api/map" ? MAP
            : route === "api/fleets" ? FLEETS
              : route === "api/industry" ? INDUSTRY
                : route === "api/art" ? { available: false, chrome: [] }
                  : route === "api/hiring" ? { online: true, pilots: [] }
                    : { available: false, nowMs: 1, dbPath: "-", namesLoaded: true, contracts: [], message: "-" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);
  const settle = async (times = 6) => {
    for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();
  const fire = async (id, type, event) => {
    const handlers = listeners.get(id + ":" + type) || [];
    assert.ok(handlers.length, "no " + type + " handler on #" + id);
    for (const handler of handlers) handler(event);
    await settle();
  };
  const click = (id, matches) => fire(id, "click", { target: { closest: (selector) => matches[selector] || null } });
  return {
    app,
    nodes,
    listeners,
    location,
    requests,
    storage,
    settle,
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    hidden: (id) => Boolean(nodes.get(id) && nodes.get(id).hidden),
    async open() {
      app.shell.selectTab("population");
      await settle();
    },
    view: (key) => click("popseg", { "button[data-popview]": { dataset: { popview: key } } }),
    change: (id, value) => fire(id, "change", { target: { value } }),
    click,
    since(start, route) {
      return requests.slice(start).filter((url) => url.split("?", 1)[0] === route);
    },
  };
}

test("Population is a workspace, and the Pilots and Crews tabs are gone from the page", async () => {
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "panel.html"), "utf8");
  for (const gone of ['id="tab-pilots"', 'id="tab-crews"', 'data-tab="pilots"', 'data-tab="crews"']) {
    assert.ok(!html.includes(gone), gone + " is still in the page");
  }
  for (const present of ['data-ws="atlas"', 'data-ws="population"', 'data-ws="crews"', 'id="ws-population"']) {
    assert.ok(html.includes(present), present + " is missing");
  }
  const panel = await bootPopulation();
  await panel.open();
  assert.equal(panel.hidden("ws-population"), false);
  assert.equal(panel.hidden("ws-crews"), true, "the landing workspace is hidden once another opens");
});

test("Pilots filters go to the server before the cap, and a row opens the pilot", async () => {
  const panel = await bootPopulation();
  await panel.open();
  const start = panel.requests.length;
  await panel.change("pfrole", "miner");
  const [asked] = panel.since(start, "api/pilots");
  assert.ok(asked && asked.includes("role=miner") && asked.includes("limit=100"), asked);
  assert.match(panel.nodes.get("pcount").textContent, /filtered by the server, before the cap/);

  const table = panel.html("pwrap");
  assert.match(table, /<tr data-actor="a-1" data-ent="pilot:a-1">/, table);
  assert.match(table, /data-ent="fleet:f-miner"/, "the job cell opens the pilot's fleet");
  assert.equal(clickMention(panel.listeners, table, "pilot"), "pilot:a-1");
  await panel.settle();
  assert.equal(panel.app.inspector.inspectorCurrent().type, "pilot");
  assert.ok(!panel.html("pfrole").includes('value="Manufacturer"'),
    "Manufacturer is its own view, not a role among the ships");
});

test("the region histogram rolls systems up with the page's star map, and a poll does not re-walk it", async () => {
  const panel = await bootPopulation();
  await panel.open();
  assert.deepEqual(panel.requests.filter((url) => url.startsWith("api/pilots/systems")),
    ["api/pilots/systems?all=1"], "one walk for the unfiltered set");
  const regions = panel.html("pregions");
  assert.ok(regions.includes("Heimatar") && regions.includes("The Forge"), regions);
  assert.match(regions, /Where these 9 are, by region/);

  const start = panel.requests.length;
  await panel.app.population.pollPopulation();
  assert.equal(panel.since(start, "api/pilots").length, 1, "the poll re-reads the table");
  assert.equal(panel.since(start, "api/pilots/systems").length, 0, "and not the histogram");
  assert.equal(panel.requests.filter((url) => url === "api/map").length, 1, "the star map is read once");

  // A changed filter is a different question, so it is asked once.
  await panel.change("pfhull", "Mining Barge");
  assert.deepEqual(panel.since(start, "api/pilots/systems"), ["api/pilots/systems?hull=Mining+Barge"]);
});

test("a region bar filters the table on the server in one click, and opens its systems", async () => {
  const panel = await bootPopulation();
  await panel.open();
  let start = panel.requests.length;
  await panel.click("pregions", { "button[data-pregion]": { dataset: { pregion: "0" } } });
  const [asked] = panel.since(start, "api/pilots");
  assert.ok(asked && asked.includes("region=10000033"), "the region's SDE ID goes to the server: " + asked);
  assert.equal(panel.since(start, "api/pilots/systems").length, 0, "the histogram is not narrowed by its own pick");
  const regions = panel.html("pregions");
  assert.match(regions, /filtered to <b>Heimatar<\/b>/, regions);
  assert.ok(regions.includes('data-psys="' + PEROLD + '"') && regions.includes('data-psys="' + AMAMAKE + '"'), regions);
  assert.ok(!regions.includes('data-psys="' + JITA + '"'), "only the picked region's systems");

  start = panel.requests.length;
  await panel.click("pregions", { "button[data-psys]": { dataset: { psys: String(AMAMAKE) } } });
  assert.ok(panel.since(start, "api/pilots")[0].includes("system=" + AMAMAKE), "a system narrows further");

  start = panel.requests.length;
  await panel.click("pregions", { "button[data-pregion]": { dataset: { pregion: "1" } } });
  const moved = panel.since(start, "api/pilots")[0];
  assert.ok(moved.includes("region=10000002") && !moved.includes("system="),
    "another region replaces the region and drops a system outside it: " + moved);

  start = panel.requests.length;
  await panel.click("pregions", { "button[data-pregionclear]": {} });
  assert.ok(!panel.since(start, "api/pilots")[0].includes("region="), "and Every region clears it");
});

test("the Cover filter and the Uncovered pilots built-in send uncovered=1", async () => {
  const storage = createFakeStorage();
  const panel = await bootPopulation({ storage });
  await panel.open();
  let start = panel.requests.length;
  await panel.change("pfcover", "uncovered");
  assert.ok(panel.since(start, "api/pilots")[0].includes("uncovered=1"));
  await panel.change("pfcover", "");

  assert.ok(panel.html("psaved").includes("Uncovered pilots"), panel.html("psaved"));
  start = panel.requests.length;
  await panel.click("psaved", { "button[data-pfilter]": { dataset: { pfilter: "uncovered" } } });
  assert.ok(panel.since(start, "api/pilots")[0].includes("uncovered=1"));
  assert.match(panel.html("psaved"), /class="pchip on"><button type="button" data-pfilter="uncovered"/,
    "the chip reads as applied");

  // Saved with a region, the pair comes back after a remount.
  await panel.click("pregions", { "button[data-pregion]": { dataset: { pregion: "1" } } });
  await panel.click("psaved", { "button[data-pfiltersave]": { disabled: false, dataset: {} } });
  const kept = JSON.parse(storage.getItem("luMonitor.population.filters"));
  assert.equal(kept[0].filter.region, "10000002");
  assert.equal(kept[0].filter.uncovered, "uncovered");
  assert.match(kept[0].name, /The Forge · waiting for cover/);
  const again = await bootPopulation({ storage });
  await again.open();
  start = again.requests.length;
  await again.click("psaved", { "button[data-pfilter]": { dataset: { pfilter: "user:0" } } });
  const asked = again.since(start, "api/pilots")[0];
  assert.ok(asked.includes("region=10000002") && asked.includes("uncovered=1"), asked);
});

test("the convoy value filter narrows fleets on the page and survives a remount", async () => {
  const storage = createFakeStorage();
  const panel = await bootPopulation({ storage });
  await panel.open();
  await panel.view("fleets");
  assert.ok(panel.html("fwrap").includes("f-small") && panel.html("fwrap").includes("2.50B"), panel.html("fwrap"));
  const start = panel.requests.length;
  await panel.change("fvalue", "1000000000");
  assert.equal(panel.since(start, "api/fleets").length, 0, "a complete answer is narrowed here");
  const table = panel.html("fwrap");
  assert.ok(table.includes("f-haul") && !table.includes("f-small") && !table.includes("f-miner"), table);

  const again = await bootPopulation({ storage });
  await again.open();
  await again.view("fleets");
  assert.equal(again.nodes.get("fvalue").value, "1000000000", "the floor is kept");
  assert.ok(!again.html("fwrap").includes("f-small"), again.html("fwrap"));
});

test("the Convoys over 1 B built-in opens Fleets with the floor set", async () => {
  const panel = await bootPopulation();
  await panel.open();
  assert.ok(panel.html("psaved").includes("Convoys over 1 B"));
  await panel.click("psaved", { "button[data-pfilter]": { dataset: { pfilter: "convoys" } } });
  assert.equal(panel.app.population.populationView, "fleets");
  assert.equal(panel.nodes.get("fvalue").value, "1000000000");
  const table = panel.html("fwrap");
  assert.ok(table.includes("f-haul") && !table.includes("f-small"), table);
});

test("Show on Atlas paints the matched role on the Atlas", async () => {
  const panel = await bootPopulation();
  await panel.open();
  await panel.change("pfrole", "miner");
  await panel.click("pregions", { "button[data-patlas]": {} });
  assert.equal(panel.app.shell.tab, "atlas");
  assert.equal(panel.app.atlas.atlasFill, "role:miner");
});

test("saved filters survive a remount, and the built-ins set the server's parameters", async () => {
  const storage = createFakeStorage();
  const first = await bootPopulation({ storage });
  await first.open();
  await first.change("pfrole", "miner");
  await first.click("psaved", { "button[data-pfiltersave]": { disabled: false, dataset: {} } });
  const kept = JSON.parse(storage.getItem("luMonitor.population.filters"));
  assert.equal(kept.length, 1);
  assert.equal(kept[0].filter.role, "miner");

  const second = await bootPopulation({ storage });
  await second.open();
  assert.ok(second.html("psaved").includes("Miner"), second.html("psaved"));
  let start = second.requests.length;
  await second.click("psaved", { "button[data-pfilter]": { dataset: { pfilter: "user:0" } } });
  assert.ok(second.since(start, "api/pilots")[0].includes("role=miner"));

  start = second.requests.length;
  await second.click("psaved", { "button[data-pfilter]": { dataset: { pfilter: "grid" } } });
  assert.ok(second.since(start, "api/pilots")[0].includes("presence=real"), "On grid now is presence=real");
});

test("Workforce shows the manufacturers with their tier, R&D limits and policy line", async () => {
  const panel = await bootPopulation();
  await panel.open();
  const start = panel.requests.length;
  await panel.view("workforce");
  const table = panel.html("pwrap");

  assert.ok(panel.since(start, "api/pilots").some((url) => url.includes("role=Manufacturer")));
  assert.ok(table.includes("Alden B. Chen"));
  assert.ok(table.includes("Competent tier"));
  assert.ok(table.includes("7 science"));
  assert.ok(table.includes("2 R&amp;D"));
  assert.ok(table.includes("Specialised Caldari · invention skills 2"));
  assert.ok(!table.includes("undefined"));
  assert.match(table, /data-ent="corp:1000019"/, "a worker's corporation opens it");

  const policy = panel.html("ppolicy");
  // Whatever digit grouping the locale draws.
  assert.ok(/1\D?457 manufacturers/.test(policy) && policy.includes("3 legacy rows") &&
    policy.includes("R&amp;D skill policy r2"), policy);
  assert.equal(panel.since(start, "api/pilots/systems").length, 0, "the histogram is the ships' only");
});

test("Workforce displays a pirate Manufacturer's saved workplace", async () => {
  const worker = { ...MANUFACTURERS.pilots[0], actorID: "living_actor_4474",
    corporationName: "Serpentis Corporation", stationID: 60012862,
    stationName: "A-1CON X - Moon 10 - Serpentis Corporation Chemical Storage",
    systemID: 30004619, systemName: "A-1CON" };
  const panel = await bootPopulation({ manufacturers: { ...MANUFACTURERS, pilots: [worker] } });
  await panel.open();
  await panel.view("workforce");
  assert.ok(panel.html("pwrap").includes(worker.stationName));
  assert.ok(panel.html("pwrap").includes(worker.corporationName));
  assert.ok(!panel.html("pwrap").includes("Malkalen V - Moon 3"));
});

test("Fleets reads one route, scopes a corporation on the server and the rest on the page", async () => {
  const panel = await bootPopulation();
  await panel.open();
  let start = panel.requests.length;
  await panel.view("fleets");
  assert.deepEqual(panel.since(start, "api/fleets"), ["api/fleets?all=1"]);
  assert.equal(panel.since(start, "api/pilots").length, 0, "only the open view polls");
  const table = panel.html("fwrap");
  assert.ok(table.includes("f-miner") && table.includes("f-haul"), table);
  assert.equal(clickMention(panel.listeners, table, "fleet"), "fleet:f-miner");

  start = panel.requests.length;
  await panel.change("ffamily", "hauler");
  assert.equal(panel.since(start, "api/fleets").length, 0, "a complete answer is narrowed here");
  assert.ok(!panel.html("fwrap").includes("f-miner") && panel.html("fwrap").includes("f-haul"));

  await panel.change("fcorp", String(CORP));
  assert.deepEqual(panel.since(start, "api/fleets"), ["api/fleets?corp=" + CORP]);
});

test("Corporations read the industry summary and say it is a snapshot, and how old", async () => {
  const panel = await bootPopulation();
  await panel.open();
  await panel.view("corps");
  const table = panel.html("cwrap");
  assert.ok(table.includes("Guristas Production") && table.includes("81%") && table.includes("4 uncovered"), table);
  assert.equal(clickMention(panel.listeners, table, "corp"), "corp:" + CORP);
  const source = panel.html("popsrc");
  assert.ok(source.includes("snapshot") && source.includes("00:00:42 old"), source);
});

test("Pilots says it is live, and a bridge that drops keeps the last page, marked", async () => {
  let down = false;
  const panel = await bootPopulation({
    pilots: () => (down ? { online: false, error: "connect ECONNREFUSED" } : PILOTS),
  });
  await panel.open();
  assert.match(panel.html("popsrc"), /srcpill live/);
  down = true;
  await panel.app.population.pollPopulation();
  const source = panel.html("popsrc");
  assert.ok(source.includes("srcpill down") && source.includes("ECONNREFUSED") &&
    source.includes("Showing the read from"), source);
  assert.ok(panel.html("pwrap").includes("Aiko Tan"), "the last good page stays on screen");
});

test("a server too old for the cargo filter says the list came back unfiltered", async () => {
  // Fitting's picker case, moved with the picker. An unknown query parameter on
  // a route that exists is ignored rather than refused, so the list comes back
  // whole; a row with no carryingCargo is the only thing that gives it away.
  const strip = (row) => { const copy = { ...row }; delete copy.carryingCargo; return copy; };
  const old = await bootPopulation({ pilots: () => ({ ...PILOTS, pilots: PILOTS.pilots.map(strip) }) });
  await old.open();
  await old.change("pfcargo", "carrying");
  const note = old.html("pmessage");
  assert.ok(note.includes("does not know the cargo filter yet") && note.includes("Restart it"), note);
  assert.match(old.html("pwrap"), /data-ent="pilot:a-1"/, "and the list is still drawn under it");

  const current = await bootPopulation({
    pilots: () => ({ ...PILOTS, pilots: PILOTS.pilots.map((row) => ({ ...row, carryingCargo: true })) }),
  });
  await current.open();
  await current.change("pfcargo", "carrying");
  assert.ok(!current.html("pmessage").includes("does not know the cargo filter"));
});

// ---- the ship half: what each pilot is doing, and what an active hauler is hauling ----

// The panel formats numbers with `toLocaleString()`, so "40,500" is "40 500" on
// an en-ZA machine. Digits with their group separators removed read the same
// everywhere (comma, space, no-break space, narrow no-break space).
function plain(html) {
  return String(html).replace(/(\d)[,\s  ](?=\d{3}\b)/g, "$1");
}

const SHIP_ROW = {
  actorID: "living_actor_0277", name: "Malola Hourille", role: "hauler",
  shipLabel: "Caldari Industrial Company Freight Vessel", shipGroupName: "Hauler",
  corporationName: "Caldari Industrial Company", phase: "virtual_transit", assignment: "freight",
  flightID: "f-haul", materialized: false, systemName: "Sivala", security: 0.9, physics: null,
  destinationSystemName: "Saatuban", destinationArrived: false,
};

const HAULING_ROW = {
  ...SHIP_ROW,
  activity: {
    key: "hauling", rank: 10, label: "Hauling", blocker: null, source: "work_contract",
    workID: "LEJ-000019",
  },
  work: {
    kind: "job", jobID: "LEJ-000019", jobKind: "station_freight", jobStatus: "in_transit",
    stage: "carrying", requestID: "ORD-77",
    purpose: { kind: "production_input", label: "Production input" },
    assignmentCargo: { typeID: 1230, typeName: "Veldspar", quantity: 40_500, volumeM3: 4_050, valueISK: 405_000, aboard: true },
    cargo: { typeID: 1230, typeName: "Veldspar", quantity: 13_500, volumeM3: 1_350, valueISK: 135_000, aboard: true, custodyKnown: true },
    from: { stationID: 60_000_001, stationName: "Halaima VI - Caldari Navy Assembly Plant", systemName: "Halaima" },
    to: { stationID: 60_000_009, stationName: "Saatuban IV - Ishukone Corporation Factory", systemName: "Saatuban" },
    legTo: { stationID: 60_000_009, stationName: "Saatuban IV - Ishukone Corporation Factory", systemName: "Saatuban" },
    route: { jumps: 4, currentIndex: 2, nextSystem: { systemName: "Otosela" }, currentSystem: { systemName: "Sivala" } },
    etaAtMs: 1_700_000_000_000 + 12 * 60_000, etaSource: "planned_travel_minutes", gaps: [],
  },
};

const BLOCKED_ROW = {
  ...SHIP_ROW, actorID: "living_actor_0400", name: "Kajus Mogikura", phase: "docked",
  assignment: "available", work: null,
  activity: {
    key: "blocked", rank: 70, label: "Blocked", blocker: "AWAITING_CORPORATION_HULL_STOCK",
    source: "work_contract",
  },
};

const GAP_ROW = {
  ...SHIP_ROW, actorID: "living_actor_0500", name: "Shapisin Anes",
  activity: { key: "loading", rank: 40, label: "Loading", blocker: null, source: "work_contract" },
  work: {
    kind: "job", jobID: "LEJ-000020", stage: "reserving_cargo", requestID: null, purpose: null,
    cargo: { typeID: 1224, typeName: "Pyroxeres", quantity: 13_500, aboard: false },
    from: { stationID: 60_000_002, stationName: "Otosela V", systemName: "Otosela" },
    to: null, legTo: null, route: null, etaAtMs: null,
    gaps: ["final destination not recorded on this job", "no route recorded on this job or flight"],
  },
};

function shipPayload(rows, view = {}) {
  return {
    online: true, available: true, serverTime: 1_700_000_000_000, scanned: 5000,
    matched: rows.length, page: 0, pageSize: 100, pages: 1,
    facets: {
      roles: ["hauler"], corporations: [], hullGroups: [],
      activities: ["hauling", "loading", "blocked"],
    },
    activityView: {
      available: true, evidence: true, ageMs: 1200, cacheMs: 5000, requested: null, applied: null,
      ...view,
    },
    pilots: rows,
  };
}

async function bootShips(payloadFor) {
  const panel = await bootPopulation({ pilots: payloadFor });
  await panel.open();
  const lastPilots = () => {
    const asked = panel.requests.filter((url) => url.split("?", 1)[0] === "api/pilots");
    return new URLSearchParams(asked[asked.length - 1].split("?")[1] || "");
  };
  const sortActivity = () => panel.click("pwrap", { "th[data-sort]": { dataset: { sort: "activity" } } });
  return { ...panel, lastPilots, sortActivity };
}

test("an active hauler's row says what it hauls, from where, and to its final destination", async () => {
  const panel = await bootShips(() => shipPayload([HAULING_ROW]));
  const table = plain(panel.html("pwrap"));
  assert.ok(table.includes("Hauling"), "the activity word");
  assert.ok(table.includes("Flight assignment: 40500"), "the quantity");
  assert.ok(table.includes("This pilot’s hold: 13500"));
  assert.ok(table.includes("Veldspar"), "the item");
  assert.ok(table.includes("Halaima VI - Caldari Navy Assembly Plant"), "the pickup");
  assert.ok(table.includes("Final: Saatuban IV - Ishukone Corporation Factory"), "the final destination");
  assert.ok(table.includes("jump 2 of 4"), "the leg");
  assert.ok(table.includes("Otosela"), "the next system");
  assert.ok(table.includes("job LEJ-000019"), "the job id");
  assert.ok(table.includes("request ORD-77"), "the request id");
  assert.ok(table.includes("Production input"), "what the job is for");
  assert.ok(table.includes("est. arrival in ~12 min"), "the estimate");
  assert.ok(table.includes("planner's estimate"), "and that it is an estimate");
  assert.match(table, /data-ent="fleet:f-haul"/, "the assignment still opens the pilot's fleet");
  assert.ok(!table.includes("undefined") && !table.includes("null"));
});

test("a blocked pilot shows why, in words", async () => {
  const panel = await bootShips(() => shipPayload([BLOCKED_ROW]));
  const table = panel.html("pwrap");
  assert.ok(table.includes("Blocked"));
  assert.ok(table.includes("Awaiting corporation hull stock"));
  assert.ok(!table.includes("AWAITING_CORPORATION_HULL_STOCK"));
});

test("a crew member with no held cargo shows the flight assignment and an empty personal hold", async () => {
  const row = { ...HAULING_ROW, role: "escort", work: { ...HAULING_ROW.work,
    cargo: { ...HAULING_ROW.work.cargo, quantity: 0, volumeM3: 0, valueISK: 0, aboard: false, custodyKnown: true } } };
  const panel = await bootShips(() => shipPayload([row]));
  const table = plain(panel.html("pwrap"));
  assert.ok(table.includes("Flight assignment: 40500"));
  assert.ok(table.includes("This pilot’s hold: 0"));
  assert.ok(!table.includes("This pilot’s hold: 40500"));
});

test("eligible unassigned transport is ready for work in the row and activity filter", async () => {
  const ready = {
    ...SHIP_ROW, phase: "docked", assignment: "available", work: null,
    activity: { key: "idle_ready", rank: 60, label: "Ready for work",
      blocker: null, contractStatus: "idle_ready", source: "work_contract" },
  };
  const panel = await bootShips(() => ({
    ...shipPayload([ready, BLOCKED_ROW]),
    facets: { roles: ["hauler"], corporations: [], hullGroups: [],
      activities: ["idle_ready", "blocked"] },
  }));
  assert.ok(panel.html("pwrap").includes("Ready for work"));
  assert.ok(panel.html("pwrap").includes("Awaiting corporation hull stock"));
  assert.ok(!panel.html("pwrap").includes("Docked, no job"));
  assert.ok(panel.html("pfactivity").includes('value="idle_ready"'));
  assert.ok(panel.html("pfactivity").includes("Ready for work"));
  await panel.change("pfactivity", "idle_ready");
  assert.strictEqual(panel.lastPilots().get("activity"), "idle_ready");
});

test("a job that lacks its destination says so instead of showing one", async () => {
  const panel = await bootShips(() => shipPayload([GAP_ROW]));
  const table = plain(panel.html("pwrap"));
  assert.ok(table.includes("Final: <span class=\"muted\">not recorded</span>"));
  assert.ok(table.includes("Not recorded: final destination not recorded on this job"));
  assert.ok(table.includes("13500"));
  assert.ok(table.includes("not yet aboard"));
});

test("clicking the Activity header sorts on the server, then reverses, then resets", async () => {
  const panel = await bootShips((query) => shipPayload([HAULING_ROW, BLOCKED_ROW], {
    requested: query.get("sort") ? { by: "activity", dir: query.get("dir") } : null,
    applied: query.get("sort") ? { by: "activity", dir: query.get("dir") } : null,
  }));
  // Unsorted to begin with: the request carries no ordering, and the header no arrow.
  assert.strictEqual(panel.lastPilots().get("sort"), null);
  assert.ok(panel.html("pwrap").includes('aria-sort="none"'));

  await panel.sortActivity();
  assert.strictEqual(panel.lastPilots().get("sort"), "activity");
  assert.strictEqual(panel.lastPilots().get("dir"), "asc");
  assert.ok(panel.html("pwrap").includes('aria-sort="ascending"'));

  await panel.sortActivity();
  assert.strictEqual(panel.lastPilots().get("dir"), "desc");
  assert.ok(panel.html("pwrap").includes('aria-sort="descending"'));

  await panel.sortActivity();
  assert.strictEqual(panel.lastPilots().get("sort"), null, "the third click is the server's own order");
  assert.ok(panel.html("pwrap").includes('aria-sort="none"'));
});

test("the arrow follows what the server applied, not what was clicked", async () => {
  // A runtime too old to sort answers with the list in its own order.
  const panel = await bootShips(() => shipPayload([HAULING_ROW], {
    requested: { by: "activity", dir: "asc" }, applied: null,
  }));
  await panel.sortActivity();
  assert.strictEqual(panel.lastPilots().get("sort"), "activity");
  assert.ok(panel.html("pwrap").includes('aria-sort="none"'), "no arrow over rows that are not sorted");
});

test("sorting keeps a filter, and a new sort starts again at the first page", async () => {
  const panel = await bootShips(() => ({ ...shipPayload([HAULING_ROW]), pages: 4, matched: 350 }));
  await panel.change("pfactivity", "hauling");
  assert.strictEqual(panel.lastPilots().get("activity"), "hauling");
  // Go to page 2, then change the order: page 2 of one order is not page 2 of another.
  await panel.click("ppager", { "button[data-page]": { dataset: { page: "next" }, disabled: false } });
  assert.strictEqual(panel.lastPilots().get("page"), "1");
  await panel.sortActivity();
  assert.strictEqual(panel.lastPilots().get("page"), null);
  assert.strictEqual(panel.lastPilots().get("activity"), "hauling");
  assert.strictEqual(panel.lastPilots().get("sort"), "activity");
});

test("the activity dropdown offers what the server found, in the server's order", async () => {
  const panel = await bootShips(() => shipPayload([HAULING_ROW]));
  const options = panel.html("pfactivity");
  const at = (label) => options.indexOf(label);
  assert.ok(at("Anything") >= 0);
  assert.ok(at("Hauling") > at("Anything"));
  assert.ok(at("Loading") > at("Hauling"));
  assert.ok(at("Blocked") > at("Loading"));
  assert.ok(!options.includes("Delivering"), "an activity nobody has is not on offer");
});

test("Workforce neither sorts nor sends the ship activity filter", async () => {
  const panel = await bootShips(() => shipPayload([HAULING_ROW]));
  await panel.change("pfactivity", "hauling");
  await panel.sortActivity();
  await panel.view("workforce");
  const query = panel.lastPilots();
  assert.strictEqual(query.get("role"), "Manufacturer");
  assert.strictEqual(query.get("sort"), null);
  assert.strictEqual(query.get("activity"), null);
  assert.strictEqual(panel.nodes.get("pfactivity").disabled, true);
  assert.ok(!panel.html("pwrap").includes('data-sort="activity"'), "workers have no sortable header");
});

test("a page with no classification falls back to the old Doing column", async () => {
  const legacy = { ...SHIP_ROW, activity: null, work: null };
  const panel = await bootShips(() => shipPayload([legacy], { available: false }));
  const table = panel.html("pwrap");
  assert.ok(table.includes("<th>Doing</th>"), "the old header");
  assert.match(table, /data-ent="fleet:f-haul"/, "the assignment text still opens the fleet");
  assert.ok(!table.includes('data-sort="activity"'), "no header to sort on when the runtime cannot");
});
