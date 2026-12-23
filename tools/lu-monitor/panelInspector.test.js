"use strict";
/**
 * The inspector, mounted as the browser runs it.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelInspector.test.js
 *
 * One column that opens any entity a workspace mentions. The cases follow the
 * operator's thread -- fleet, member, fit, corporation, base -- and then the
 * column's own promises: it survives a workspace switch, back and forward
 * restore the entity and its tab, a link in the address bar opens it, the one
 * teleport posts what the old ones posted, the caveats travel with their
 * content, and a bridge that is down reads as down rather than as zero.
 *
 * Two old tabs live here now, and their cases came with them (at the bottom):
 * Local space is the system's Traffic and Grid tabs, and Fitting is the pilot's
 * Fit, Cargo and Pilot tabs. Fitting's picker is Population's Pilots view, and
 * its cargo-filter note moved to panelPopulation.test.js.
 *
 * Each workspace's own test file proves it draws a mention the listener opens
 * (search for `clickMention`); this file proves what happens after.
 */

const test = require("node:test");
const assert = require("node:assert");

const { clickMention, createFakeDocument, createFakeLocation, mountModules } = require("./panelDom.js");

const JITA = 30_000_142;
const PEROLD = 30_002_659;
const CORP = 1_000_001;
const STATION = 60_000_001;
const BELT = 40_000_001;
const ACTOR = 9_001;

const FLEETS = {
  online: true,
  ok: true,
  available: true,
  fleets: [{
    flightID: "f-miner",
    family: "miner",
    phase: "duty",
    activity: "mining",
    homeCorporationID: CORP,
    homeCorporationName: "Guristas Production",
    homeSystemID: JITA,
    currentSystemID: PEROLD,
    nextSystemID: 0,
    routeSystemIDs: [JITA, PEROLD],
    routeIndex: 1,
    materialized: false,
    pilotCount: 1,
    members: [{ actorID: "a-1", hull: "Retriever", shipTypeID: 17_478, role: "miner", skillTier: "competent" }],
    duty: { anchorID: BELT, anchorName: "Perold I - Asteroid Belt 1", resourceFamily: "ore", ore: [] },
    ore: [],
    cargo: { items: [], valueISK: 0 },
    contactFlightIDs: [],
    guardFlightIDs: [],
  }],
};

// /api/fleet, as the bridge answers it: the fleets above are out, "f-docked" is in its
// berth in Perold, "f-lost" died there, and anything else is gone.
function fleetLookup(flightID) {
  const base = { online: true, ok: true, available: true, flightID, fleet: null, systemID: 0 };
  const out = FLEETS.fleets.find((row) => row.flightID === flightID);
  if (out) return { ...base, status: "active", fleet: out, systemID: out.currentSystemID };
  if (flightID === "f-docked") {
    const fleet = { ...FLEETS.fleets[0], flightID, phase: "docked", activity: "available", duty: null,
      routeSystemIDs: [], routeIndex: -1 };
    return { ...base, status: "docked", fleet, systemID: PEROLD };
  }
  if (flightID === "f-lost") return { ...base, status: "lost", systemID: PEROLD, lostAtMs: 1 };
  return { ...base, status: "gone" };
}

function ship(overrides = {}) {
  return {
    actorID: "a-1",
    pilotName: "Aiko Tan",
    typeID: 17_478,
    typeName: "Retriever",
    corporationID: CORP,
    corporationName: "Guristas Production",
    systemID: PEROLD,
    systemName: "Perold",
    security: 0.3,
    flightID: "f-miner",
    virtual: true,
    loadoutName: "Retriever Doctrine",
    slots: { high: [{ typeID: 1, typeName: "Strip Miner I", online: true }] },
    emptySlots: { high: 1 },
    profile: { source: "hull", fallbackReason: "no fitted state", maxVelocity: 100, alignTimeSeconds: 10, warpSpeedAU: 3 },
    cargo: {
      available: true,
      capacitySource: "hull",
      holds: [{ key: "ore", label: "Ore hold", capacityM3: 27_500, usedM3: 0, items: [] }],
    },
    ...overrides,
  };
}

const INDUSTRY = {
  online: true,
  running: true,
  corporations: [{
    corporationID: CORP,
    corporationName: "Guristas Production",
    hqSystemID: PEROLD,
    hqSystemName: "Perold",
    stationCount: 1,
    activeJobs: 2,
    stalledJobs: 0,
    jobsBuiltLastDay: 3,
    unitsBuiltLastDay: 9,
    losses: null,
    replacement: null,
    operationalTerritory: {
      bases: [{ stationID: STATION, stationName: "Perold V - Moon 1", systemID: PEROLD, systemName: "Perold", kind: "headquarters" }],
    },
  }],
};

const TERRITORY = {
  online: true,
  ok: true,
  available: true,
  windowMs: 6 * 3_600_000,
  halfLifeMs: 3_600_000,
  areas: [{ systemID: PEROLD, systemName: "Perold", security: 0.3, weight: 4.5, losses: 1, sightings: 2, hunts: 0, ageMs: 60_000 }],
  hunts: [],
  // The runtime's cooperation projection, one empire of it: what the faction
  // page reads. Carried on this same answer, so a faction costs no route.
  factions: [{
    factionID: 500_010, factionName: "Guristas Pirates", industryWorkersIncluded: false,
    pilots: 4, flights: 2, available: 1, committed: 1, grounded: 0, patrols: 1, escorts: 0,
    responses: 0, returning: 0, shortagePilots: 1, unservedSystemIDs: [JITA], unstaffedBases: 1,
    specialties: [{
      corporationID: CORP, corporationName: "Guristas Production", specialty: "patrol",
      pilots: 4, flights: 2, available: 1, committed: 1, grounded: 0, shortagePilots: 1,
      bases: [{ stationID: STATION, stationName: "Perold V - Moon 1", systemID: PEROLD, systemName: "Perold",
        security: 0.3, flights: 0, pilots: 0 }],
    }],
  }],
  territories: [{
    corporationID: CORP,
    corporationName: "Guristas Production",
    factionID: 500_010,
    factionName: "Guristas Pirates",
    geography: { claimedSystemIDs: [PEROLD] },
    bases: [{
      stationID: STATION, stationName: "Perold V - Moon 1", systemID: PEROLD, systemName: "Perold",
      security: 0.3, kind: "headquarters", permission: "owned", operatingSystemIDs: [PEROLD],
      deploymentFlightIDs: ["f-miner"],
    }],
  }],
};

const PILOTS = {
  online: true,
  available: true,
  matched: 1,
  page: 0,
  pageSize: 100,
  pages: 1,
  facets: { roles: [], corporations: [], hullGroups: [] },
  pilots: [{
    actorID: "a-1", name: "Aiko Tan", corporationID: CORP, corporationName: "Guristas Production",
    shipLabel: "Retriever", systemID: PEROLD, systemName: "Perold", security: 0.3,
  }],
};

// The Local-space snapshot for one system, as bots.readSystem writes it.
const BOTS = {
  available: true,
  system: { id: PEROLD, name: "Perold", security: 0.3, region: "The Citadel" },
  snapshot: { ageMs: 12_000, stale: false },
  flights: [{
    flightID: "f-miner", corporationName: "Guristas Production", corporationID: CORP,
    familyLabel: "Mining wing", activityLabel: "mining", pilotCount: 1, physical: false,
  }],
};

async function bootPanel({
  hash = "", actorSystemID = JITA, fitdetail = null, bots = BOTS, fit = null, actor = undefined,
  contracts = [], gasSites = { online: true, ok: true, available: true, sites: [] }, fleet = null,
  clock = null, industry = null,
} = {}) {
  const pilots = actor === null ? []
    : [actor || { characterID: ACTOR, characterName: "Rin Kado", systemID: actorSystemID, systemName: "Here" }];
  const { document, nodes, listeners } = createFakeDocument();
  const location = createFakeLocation(hash);
  const requests = [];
  const posts = [];
  const intervals = [];
  let detail = fitdetail || ((actorID) => ({ online: true, ok: true, available: true, ship: ship({ actorID }) }));
  const DateImpl = clock ? Object.assign(function FakeDate(...args) { return new Date(...args); }, Date, { now: () => clock() }) : Date;
  const context = {
    console, Date: DateImpl, Math, JSON, URL, URLSearchParams,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 1, addEventListener() {}, location },
    location,
    navigator: { userAgent: "node" },
    async fetch(url, init) {
      const text = String(url);
      const route = text.split("?", 1)[0];
      if (init && init.method === "POST") {
        posts.push({ route, body: JSON.parse(init.body) });
        return {
          ok: true, status: 200,
          async json() { return { online: true, success: true, message: "Teleported.", command: "/solar Perold" }; },
        };
      }
      requests.push(text);
      const actorID = new URLSearchParams(text.split("?")[1] || "").get("actorID");
      const body = route === "api/gas-sites" ? gasSites : route === "api/fleets" ? FLEETS
        : route === "api/fleet" ? (fleet ? { online: true, ok: true, available: true, status: "active", fleet }
          : fleetLookup(new URLSearchParams(text.split("?")[1] || "").get("id")))
        : route === "api/fitdetail" ? detail(actorID)
          : route === "api/industry" ? (typeof industry === "function" ? industry() : (industry || INDUSTRY))
            : route === "api/territory" ? TERRITORY
              : route === "api/pilots" ? PILOTS
                : route === "api/bots" ? bots
                : route === "api/fit" ? (fit || { online: true, available: false, reason: "docked" })
                : route === "api/art" ? { available: false, chrome: [] }
                  : route === "api/contracts" && contracts.length
                    ? { online: true, available: true, nowMs: 1, namesLoaded: true, contracts }
                  : route === "api/hiring"
                    ? { online: true, pilots }
                    : { available: false, nowMs: 1, dbPath: "-", namesLoaded: true, contracts, message: "-" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);
  const settle = async (times = 4) => {
    for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();

  const inspectorClick = async (matches) => {
    for (const handler of listeners.get("insp:click") || []) {
      handler({ target: { closest: (selector) => matches[selector] || null } });
    }
    await settle();
  };

  return {
    app,
    nodes,
    listeners,
    location,
    requests,
    posts,
    intervals,
    settle,
    body: document.body,
    setDetail(next) { detail = next; },
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    hidden: (id) => Boolean(nodes.get(id) && nodes.get(id).hidden),
    current: () => app.inspector.inspectorCurrent(),
    async open(ref) {
      clickMention(listeners, '<span data-ent="' + ref + '">', ref.split(":")[0]);
      await settle();
    },
    async mention(html, type) {
      const ref = clickMention(listeners, html, type);
      await settle();
      return ref;
    },
    tab: (id) => inspectorClick({ "[data-insp-tab]": { dataset: { inspTab: id } } }),
    nav: (what) => inspectorClick({ "[data-insp-nav]": { dataset: { inspNav: what } } }),
    teleport: () => inspectorClick({ "[data-insp-act]": { dataset: { inspAct: "teleport" } } }),
  };
}

test("system Gas sites shows finite clouds, risk and persisted replacement timing", async () => {
  const panel = await bootPanel({ gasSites: { online: true, ok: true, available: true,
    note: "Visible without probes.", sites: [{ name: "Barren Perimeter Reservoir", risk: "Defenders may attack on arrival.",
      lifecycleState: "completed", valueBand: "highsec", legacy: true, remainingVolumeM3: 0,
      respawnAtMs: Date.now() + 86400000,
      clouds: [{ name: "Fullerite-C50", originalQuantity: 3000, remainingQuantity: 0 }] }] } });
  await panel.open("system:" + JITA);
  await panel.tab("gas");
  assert.ok(panel.requests.includes("api/gas-sites?system=" + JITA));
  assert.match(panel.html("inspbody"), /Barren Perimeter Reservoir/);
  assert.match(panel.html("inspbody"), /Defenders may attack/);
  assert.match(panel.html("inspbody"), /Fullerite-C50/);
  assert.match(panel.html("inspbody"), /Replacement no earlier than/);
  assert.match(panel.html("inspbody"), /legacy site draining/);
  assert.equal(panel.posts.length, 0, "inspection makes no world changes");
  const empty = await bootPanel();
  await empty.open("system:" + JITA); await empty.tab("gas");
  assert.match(empty.html("inspbody"), /No gas site is present/);
  const down = await bootPanel({ gasSites: { online: false, available: false, error: "offline" } });
  await down.open("system:" + JITA); await down.tab("gas");
  assert.match(down.html("inspbody"), /bridge is down/i);
  assert.doesNotMatch(down.html("inspbody"), /No gas site is present/);
});

test("gas fleet details show saved demand, custody, loss and hold without an invented ore countdown", async () => {
  const gas = { status: "mining", working: false, siteSystemID: PEROLD, siteID: BELT, siteName: "Bountiful Nebula",
    typeID: 25268, typeName: "Amber Mykoserocin", requestedUnits: 40, heldUnits: 7, deliveredUnits: 0,
    lostUnits: 3, destinationStationID: STATION, destinationSystemID: JITA,
    destinationStationName: "Jita factory", holdUntilMs: Date.now() + 3600000,
    blocker: "GAS_SITE_DEFENDERS_ACTIVE" };
  const fleet = { ...FLEETS.fleets[0], phase: "mission_holding", gas,
    duty: { anchorID: BELT, anchorName: gas.siteName, resourceFamily: "gas", ore: [] },
    ore: [{ typeID: gas.typeID, typeName: gas.typeName, quantity: 7 }] };
  const panel = await bootPanel({ fleet }); await panel.open("fleet:f-miner");
  const body = panel.html("inspbody"), head = panel.html("insphead");
  assert.match(body, /Amber Mykoserocin/); assert.match(body, /40 \/ 7 \/ 0 units/);
  assert.match(body, /Lost to wrecks/); assert.match(body, /3 units/); assert.match(body, /Jita factory/);
  assert.match(body, /Task held/); assert.match(body, /site defenders active/i);
  assert.match(body, /completed cycles/); assert.doesNotMatch(body, /has no hold yet|hold due in/);
   assert.match(head, /Gas task paused in/);
   const paused = panel.app.territoryMap.normalizeFleet({ ...fleet, ore: [] }, null);
   assert.equal(paused.state, "holding"); assert.equal(panel.app.territoryMap.fleetHoldMarkup(paused), "");
   const row = panel.app.territoryMap.normalizeFleet({ ...fleet, gas: { ...gas, working: true, holdUntilMs: 0 }, ore: [] }, null);
  const hold = panel.app.territoryMap.fleetHoldMarkup(row);
  assert.match(hold, /waiting for a completed cycle/); assert.doesNotMatch(hold, /hold due in/);
   const returning = panel.app.territoryMap.normalizeFleet({ ...fleet, gas: { ...gas, status: "returning", holdUntilMs: 0 } }, null);
   assert.equal(returning.state, "returning"); assert.match(returning.label, /Gas return from/);
   const transit = panel.app.territoryMap.normalizeFleet({ ...fleet, gas: { ...gas, holdUntilMs: 0 },
     journey: { status: "outbound" } }, null);
   assert.equal(transit.state, "transit"); assert.match(transit.label, /Gas trip to/);
   const recovery = panel.app.territoryMap.normalizeFleet({ ...fleet, gas: { ...gas, holdUntilMs: 0, crewRecoveryPhase: "fallback" } }, null);
   assert.equal(recovery.state, "holding"); assert.match(recovery.label, /Gas crew recovery in/);
  assert.ok(!panel.requests.some(route => route.startsWith("api/gas-sites")), "a fleet card does not poll finite sites");
});

test("fleet, member, fit, corporation, base: the thread never needs a search", async () => {
  const panel = await bootPanel();
  assert.ok(panel.hidden("insp"), "the column is closed until something is opened");

  await panel.open("fleet:f-miner");
  assert.ok(!panel.hidden("insp"));
  assert.ok(panel.body.classList.contains("inspecting"), "the page makes room for the column");
  assert.ok(panel.requests.includes("api/fleet?id=f-miner"), "a fleet is looked up by its ID");
  assert.ok(panel.html("insphead").includes("Guristas Production"), panel.html("insphead"));
  assert.equal(panel.location.hash, "#/fleet/f-miner", "opening an entity writes the hash");

  await panel.tab("members");
  const members = panel.html("inspbody");
  assert.match(members, /data-ent="pilot:a-1" data-ent-tab="fit"/, members);

  assert.equal(await panel.mention(members, "pilot"), "pilot:a-1");
  assert.ok(panel.requests.includes("api/fitdetail?actorID=a-1"), "the member's fit is read");
  assert.ok(panel.html("inspbody").includes("Strip Miner I"), "and painted");
  assert.ok(panel.html("insphead").includes("Aiko Tan"), "the member is named once the fit is read");
  assert.match(panel.html("insptabs"), /data-insp-tab="fit" class="on"/);

  await panel.tab("pilot");
  const pilot = panel.html("inspbody");
  assert.match(pilot, /data-ent="fleet:f-miner"/, "the pilot links back to its fleet");
  assert.equal(await panel.mention(pilot, "corp"), "corp:" + CORP);
  assert.ok(panel.requests.includes("api/industry"));
  const corp = panel.html("inspbody");
  assert.ok(corp.includes("Perold V - Moon 1"), corp);

  assert.equal(await panel.mention(corp, "base"), "base:" + STATION + "-" + CORP,
    "a base is keyed by station and corporation, never by name");
  assert.ok(panel.requests.includes("api/territory"));
  assert.ok(panel.html("insphead").includes("Perold V - Moon 1"));
  assert.match(panel.html("inspbody"), /owned/i, panel.html("inspbody"));
  assert.match(panel.html("inspbody"), /data-ent="fleet:f-miner"/, "its deployed fleets are links");
  assert.match(panel.html("inspnav .crumbs"), /Aiko Tan/, "the crumbs carry the trail");
});

test("the header and every crumb wear an icon for their entity, and a fleet's is its kind's", async () => {
  const panel = await bootPanel();
  const tm = panel.app.territoryMap;
  await panel.open("fleet:f-miner");
  // Glyphs are the marker by default, so a mining fleet wears the ore glyph.
  const mining = tm.fleetIconMarkup({ kind: "mining", members: [] }, 22);
  assert.ok(panel.html("insphead").includes(mining), panel.html("insphead"));
  assert.ok(!/<div class="gly"[^>]*>F</.test(panel.html("insphead")), "the letter is gone");

  await panel.open("pilot:a-1");
  await panel.open("corp:" + CORP);
  assert.ok(panel.html("insphead").includes(tm.entityIconMarkup("corp", 22)));
  const crumbs = panel.html("inspnav .crumbs");
  // The fleet's crumb keeps its kind's icon after the column moved on.
  assert.ok(crumbs.includes(tm.fleetIconMarkup({ kind: "mining", members: [] }, 14)), crumbs);
  assert.ok(crumbs.includes(tm.entityIconMarkup("pilot", 14)), crumbs);
  assert.ok(crumbs.includes(tm.entityIconMarkup("corp", 14)), crumbs);
  assert.ok(!crumbs.includes("cmore"), "a trail that fits folds nothing");
  const icons = [tm.entityIconMarkup("system", 14), tm.entityIconMarkup("pilot", 14),
    tm.entityIconMarkup("corp", 14), tm.entityIconMarkup("base", 14), tm.entityIconMarkup("hunt", 14),
    tm.entityIconMarkup("crew", 14), tm.entityIconMarkup("faction", 14)];
  assert.strictEqual(new Set(icons).size, icons.length, "every entity type has its own icon");
});

test("when the crumbs overflow their row, the oldest fold into a menu that still goes back", async () => {
  const panel = await bootPanel();
  await panel.open("fleet:f-miner");
  // The stub lays nothing out, so the row is given a width: 250 px, and 100 px
  // for every crumb left on it.
  const box = panel.nodes.get("inspnav .crumbs");
  const trail = box.querySelector(".ctrail");
  Object.defineProperty(trail, "clientWidth", { get: () => 250 });
  Object.defineProperty(trail, "scrollWidth", {
    get: () => 100 * ((String(box.innerHTML).split('<span class="ctrail">')[1] || "")
      .match(/<span class="c(?: cur)?"/g) || []).length,
  });
  await panel.open("pilot:a-1");
  await panel.open("corp:" + CORP);
  await panel.open("system:" + PEROLD);
  const crumbs = panel.html("inspnav .crumbs");
  const [menu, row] = crumbs.split('<span class="ctrail">');
  assert.match(menu, /class="cmore"/, crumbs);
  // Two fit; the fleet and the pilot are in the menu, oldest first.
  assert.match(menu, /data-insp-crumb="3"/, menu);
  assert.match(menu, /data-insp-crumb="2"/, menu);
  assert.match(row, /data-insp-crumb="1"/, row);
  assert.match(row, /class="c cur"/, row);
  assert.ok(!/data-insp-crumb="[23]"/.test(row), row);

  // A crumb in the menu steps back as far as it says.
  for (const handler of panel.listeners.get("insp:click") || []) {
    handler({ target: { closest: (selector) => (selector === "[data-insp-crumb]"
      ? { dataset: { inspCrumb: "3" } } : null) } });
  }
  await panel.settle();
  assert.strictEqual(panel.current().type + ":" + panel.current().id, "fleet:f-miner");
});

test("a corporation's faction opens as a faction page, off the territory read, keyed by ID", async () => {
  const panel = await bootPanel();
  await panel.open("corp:" + CORP);
  await panel.tab("territory");
  const claim = panel.html("inspbody");
  assert.match(claim, /data-ent="faction:500010"[^>]*>Guristas Pirates</, "the claim card names its faction as a link");

  const before = panel.requests.length;
  assert.equal(await panel.mention(claim, "faction"), "faction:500010");
  assert.ok(panel.requests.slice(before).every((url) => url === "api/territory" || url === "api/art"),
    "a faction needs no route of its own: " + panel.requests.slice(before).join(", "));
  assert.ok(panel.html("insphead").includes("Guristas Pirates"));
  assert.equal(panel.location.hash, "#/faction/500010");
  const overview = panel.html("inspbody");
  assert.match(overview, /Waiting for hulls/);
  assert.match(overview, /not observed coverage/, "the projection's own caveat travels with it");
  assert.match(overview, /Industry workers are not included/);
  assert.match(panel.html("inspact"), /data-insp-act="atlas-paint"/, "Paint on Atlas");
  assert.ok(!panel.html("inspact").includes('data-insp-act="teleport"'), "a faction has nowhere to teleport to");

  await panel.tab("corporations");
  assert.match(panel.html("inspbody"), /data-ent="corp:1000001"/);
  await panel.tab("territory");
  const ground = panel.html("inspbody");
  assert.match(ground, /data-ent="system:30000142"/, "an unserved system is a link");
  assert.match(ground, /data-ent="base:60000001-1000001"/, "an unstaffed base is a link");

  for (const handler of panel.listeners.get("insp:click") || []) {
    handler({ target: { closest: (selector) => (selector === "[data-insp-act]"
      ? { dataset: { inspAct: "atlas-paint" } } : null) } });
  }
  await panel.settle();
  assert.equal(panel.app.shell.tab, "atlas");
  assert.equal(panel.app.territoryMap.territoryMapState().pick, "faction:500010", "the Atlas is scoped to it");
});

test("the inspector survives a tab switch, and back and forward restore the entity and its tab", async () => {
  const panel = await bootPanel();
  await panel.open("fleet:f-miner");
  await panel.tab("route");
  await panel.open("pilot:a-1");
  const fit = panel.html("inspbody");

  panel.app.shell.selectTab("conflict");
  await panel.settle();
  assert.ok(!panel.hidden("insp"), "switching workspace leaves the column open");
  assert.equal(panel.html("inspbody"), fit, "and does not repaint it");

  await panel.nav("back");
  assert.deepEqual({ ...panel.current() }, { type: "fleet", id: "f-miner", tab: "route" });
  assert.match(panel.html("insptabs"), /data-insp-tab="route" class="on"/);
  assert.equal(panel.location.hash, "#/fleet/f-miner/route?ws=conflict",
    "and the link carries the workspace it is open over");

  await panel.nav("forward");
  assert.equal(panel.current().type, "pilot");
  assert.match(panel.html("insptabs"), /data-insp-tab="fit" class="on"/,
    "an entry with no tab of its own falls back to the first");

  await panel.nav("close");
  assert.ok(panel.hidden("insp"));
  assert.ok(!panel.body.classList.contains("inspecting"));
});

test("a crew's Orders tab names the ship its bound order follows, in agreeing words", async () => {
  const panel = await bootPanel({
    hash: "#/crew/c-7/orders",
    contracts: [{
      contractID: "c-7", serial: 7, role: "miner", order: "mine", orderLabel: "Mining",
      owner: { characterID: ACTOR },
    }],
  });
  assert.match(panel.html("inspbody"),
    /Mine binds to the ship <b>Rin Kado<\/b> is flying right now, in <span class="ent" data-ent="system:30000142"/,
    panel.html("inspbody"));
});

test("a deep link opens its entity and tab on boot", async () => {
  const panel = await bootPanel({ hash: "#/pilot/a-1/cargo" });
  assert.ok(!panel.hidden("insp"));
  assert.ok(panel.requests.includes("api/fitdetail?actorID=a-1"));
  assert.match(panel.html("insptabs"), /data-insp-tab="cargo" class="on"/);
  assert.ok(panel.html("inspbody").includes("Ore hold"), panel.html("inspbody"));
});

test("a deep link to an unknown tab lands on the entity's first tab", async () => {
  const panel = await bootPanel({ hash: "#/fleet/f-miner/bogus" });
  assert.equal(panel.current().id, "f-miner");
  assert.match(panel.html("insptabs"), /data-insp-tab="overview" class="on"/);
});

test("a malformed deep link boots normally and says what it could not open", async () => {
  const panel = await bootPanel({ hash: "#/moon/7" });
  assert.ok(panel.hidden("insp"), "nothing is opened");
  const note = panel.html("linknote");
  assert.ok(note.includes("Could not open the link") && note.includes("moon"), note);
  assert.ok(panel.requests.includes("api/contracts"), "and the page still boots its first tab");
});

test("a link to a fleet nobody knows says it is gone", async () => {
  const panel = await bootPanel({ hash: "#/fleet/long-gone" });
  assert.ok(panel.html("inspbody").includes("Gone. No fleet long-gone is in the population"), panel.html("inspbody"));
  assert.ok(panel.html("insphead").includes(">gone<"), panel.html("insphead"));
  assert.equal(panel.html("inspact"), "", "and offers no teleport to nowhere");
});

test("a link to a docked fleet shows it in its berth, and Show on Atlas rings that system", async () => {
  const panel = await bootPanel();
  await panel.open("fleet:f-docked");
  assert.ok(panel.requests.includes("api/fleet?id=f-docked"));
  const body = panel.html("inspbody");
  assert.ok(body.includes("Docked in") && body.includes("data-ent=\"system:" + PEROLD + "\""), body);
  assert.ok(panel.html("insphead").includes(">docked<"), panel.html("insphead"));
  assert.ok(panel.html("inspact").includes("Show on Atlas"), panel.html("inspact"));
  const target = panel.app.inspector.inspectorMapTarget();
  assert.deepEqual({ type: target.type, systemID: target.systemID }, { type: "system", systemID: PEROLD });
});

test("a link to a lost fleet says where it was lost", async () => {
  const panel = await bootPanel();
  await panel.open("fleet:f-lost");
  const body = panel.html("inspbody");
  assert.ok(body.includes("Lost at") && body.includes("data-ent=\"system:" + PEROLD + "\""), body);
  assert.equal(panel.html("inspact"), "");
});

test("teleport posts the fleet's system, its belt and its flight, and names who moves", async () => {
  const panel = await bootPanel();
  await panel.open("fleet:f-miner");
  const bar = panel.html("inspact");
  assert.match(bar, /class="ibtn warnact" data-insp-act="teleport"/, "a write action wears the warning colour");
  assert.ok(bar.includes("Teleport to its belt"), bar);
  assert.ok(bar.includes("Moves <b>Rin Kado</b> to <b>Perold I - Asteroid Belt 1</b>"), bar);

  await panel.teleport();
  assert.deepEqual(panel.posts, [{
    route: "api/teleport",
    body: { characterID: ACTOR, systemID: PEROLD, anchorID: BELT, flightID: "f-miner" },
  }]);
  assert.ok(panel.html("inspact").includes("Teleported."), "the answer is printed under the bar");
});

test("teleport refuses where it cannot act, by the same rule for every entity", async () => {
  const panel = await bootPanel({ actorSystemID: PEROLD });
  await panel.open("system:" + PEROLD);
  const bar = panel.html("inspact");
  assert.ok(bar.includes("Already in this system."), bar);
  assert.match(bar, /data-insp-act="teleport" disabled/);
  // Standing in the system is exactly when the Sandbox can spawn here.
  assert.match(bar, /data-sandbox="rats" data-sandbox-system="30002659"[^>]*>Spawn rats here/, bar);
  assert.ok(bar.includes("Rats spawn on <b>Rin Kado</b>'s grid"), bar);

  await panel.teleport();
  assert.deepEqual(panel.posts, [], "a refused jump posts nothing");
});

test("spawning rats elsewhere explains why it needs the character there first", async () => {
  const panel = await bootPanel({ actorSystemID: JITA });
  await panel.open("system:" + PEROLD);
  const bar = panel.html("inspact");
  assert.ok(!bar.includes("data-sandbox"), "no Sandbox offer where rats cannot spawn");
  assert.ok(bar.includes("acting character's grid") && bar.includes("Teleport first"), bar);
});

test("the caveats render on the cards that carry them", async () => {
  const panel = await bootPanel();
  await panel.open("fleet:f-miner");
  assert.ok(panel.html("inspbody").includes("A wing at work has no hold yet"), panel.html("inspbody"));
  await panel.tab("route");
  assert.ok(panel.html("inspbody").includes("Exact positions are a diagnostic, not intelligence"));

  await panel.open("pilot:a-1");
  const fit = panel.html("inspbody");
  assert.ok(fit.includes("Fit is per doctrine"), fit);
  assert.ok(fit.includes("the hull's alone"), "numbers from the hull alone say so");
  await panel.tab("cargo");
  assert.ok(panel.html("inspbody").includes("catalogue figures"), "capacity is the hull's, not fitted");

  await panel.open("system:" + PEROLD);
  await panel.tab("traffic");
  assert.ok(panel.html("inspbody").includes("Local-space snapshot, written"), "the snapshot is dated");
});

test("the widened inspector draws the fitting ring beside the slot list", async () => {
  const panel = await bootPanel();
  await panel.open("pilot:a-1");
  assert.ok(!panel.html("inspbody").includes('class="ring"'), "narrow is the list alone");
  await panel.nav("widen");
  assert.ok(panel.body.classList.contains("insp-wide"));
  assert.ok(panel.html("inspbody").includes('class="ring"'), "wide adds the ring");
  assert.ok(panel.html("inspbody").includes("Strip Miner I"));
});

test("a bridge that is down reads as down, never as zero", async () => {
  const panel = await bootPanel({ fitdetail: () => ({ online: false, error: "connect ECONNREFUSED 127.0.0.1:8098" }) });
  await panel.open("pilot:a-1");
  const body = panel.html("inspbody");
  assert.ok(body.includes("The bridge is down") && body.includes("ECONNREFUSED"), body);
  assert.ok(body.includes("Nothing here is zero; it is unread."));
  assert.ok(!/\b0 of\b|>0</.test(body), "no count was drawn");

  // A read that lands and then drops keeps the last numbers, marked.
  panel.setDetail((actorID) => ({ online: true, available: true, ship: ship({ actorID }) }));
  await panel.app.inspector.pollInspector();
  assert.ok(panel.html("inspbody").includes("Strip Miner I"));
  panel.setDetail(() => ({ online: false, error: "gone" }));
  await panel.app.inspector.pollInspector();
  const stale = panel.html("inspbody");
  assert.ok(stale.includes("The bridge is down: gone.") && stale.includes("Showing the read from"), stale);
  assert.ok(stale.includes("Strip Miner I"), "the last good fit stays on screen");
});

test("a Population row opens the pilot, and its system cell opens the system", async () => {
  const panel = await bootPanel();
  // The old tab's name still lands where its content went.
  panel.app.shell.selectTab("pilots");
  await panel.settle();
  assert.equal(panel.app.shell.tab, "population");
  const table = panel.html("pwrap");
  assert.match(table, /<tr data-actor="a-1" data-ent="pilot:a-1">/, table);
  assert.match(table, /data-ent="system:30002659"/);

  assert.equal(await panel.mention(table, "pilot"), "pilot:a-1");
  assert.equal(panel.current().type, "pilot");
  assert.equal(panel.app.shell.tab, "population", "the row does not jump to the Fitting tab");
  assert.equal(panel.location.hash, "#/pilot/a-1?ws=population",
    "a link opened over a workspace carries it");
});

test("a ?ws= deep link opens its workspace under the entity", async () => {
  const panel = await bootPanel({ hash: "#/fleet/f-miner?ws=population" });
  assert.equal(panel.app.shell.tab, "population");
  assert.equal(panel.current().id, "f-miner");
  assert.ok(panel.requests.some((url) => url.startsWith("api/pilots?")), "and polls it");
  assert.equal(panel.html("linknote"), "", "with nothing to complain about");
});

test("a ?ws= naming an old tab lands on its workspace, and one naming nothing lands on the Atlas", async () => {
  const panel = await bootPanel({ hash: "#/?ws=alliances" });
  assert.equal(panel.app.shell.tab, "conflict", "the Alliances tab's war card is Conflict's now");
  assert.equal(panel.html("linknote"), "", "with nothing to complain about");

  const unknown = await bootPanel({ hash: "#/?ws=nowhere" });
  assert.equal(unknown.app.shell.tab, "atlas");
  assert.ok(unknown.html("linknote").includes("nowhere") &&
    unknown.html("linknote").includes("and there is none"), unknown.html("linknote"));
});

// ---- Local space, moved: the system's Traffic and Grid tabs ------------------
//
// The Local space tab is the system inspector now. Its snapshot cases came with
// it: an empty "on grid" count is the NORMAL state, docked pilots are folded
// away because they are not in Local, and a half-written snapshot says so. Its
// "follow my pilot" is the context bar's system link, and its system search is
// the Atlas's.

function localFlight(overrides = {}) {
  return {
    flightID: "living_flight_1", familyLabel: "Mining wing", corporationID: CORP,
    corporationName: "Ishukone Mining", factionName: "Caldari State", activityLabel: "mining",
    phaseLabel: "working a belt", dueInMs: 45_000, physical: false, docked: false, hostile: false,
    pilotCount: 3, routeClass: "intra-system", riskBand: "safe", campaignName: null,
    homeStation: { id: 60_003_760, name: "Jita IV - Moon 4" },
    job: { kind: "mining", belt: { name: "Jita VII - Asteroid Belt 3" }, cycleNumber: 2, resourceFamily: "veldspar", status: "cycling" },
    pilots: [
      { actorID: "a1", name: "Tomi Aren", state: "materialized", hull: { name: "Retriever" }, equipmentBand: "tech1", tripsCompleted: 4, losses: 0 },
      { actorID: "a2", name: "Kesh Vaal", state: "virtual", hull: { name: "Retriever" }, equipmentBand: "tech1", tripsCompleted: 0, losses: 1 },
    ],
    ...overrides,
  };
}

function localBots(overrides = {}) {
  return {
    available: true, namesLoaded: true, hullNamesLoaded: true,
    system: { id: PEROLD, name: "Perold", security: 0.3, region: "The Citadel" },
    snapshot: { updatedAtMs: 1_700_000_000_000, ageMs: 6_000, generation: 41, status: "complete", complete: true, stale: false },
    errors: [],
    totals: {
      inSpacePilots: 62, physicalPilots: 4, dockedPilots: 12, hostilePilots: 3,
      campingFlights: 1, activeEncounters: 1, activities: { mining: 20, freight: 8 },
    },
    encounters: [{
      encounterID: "enc-1", phase: "active", kind: "gate_camp", battleClass: "skirmish",
      attackerCount: 5, defenderCount: 2, victimCount: 1, gate: { name: "Perold - Perimeter gate" },
      campaignName: "Guristas pressure", materialized: true, distressBeaconActive: true,
    }],
    flights: [localFlight(), localFlight({ flightID: "living_flight_2", docked: true, phaseLabel: "waiting for work", job: null })],
    ...overrides,
  };
}

async function traffic(options = {}) {
  const panel = await bootPanel({ bots: localBots(options.bots), ...options.boot });
  await panel.open("system:" + PEROLD);
  await panel.tab("traffic");
  return panel;
}

test("the context bar's system opens that system on its Traffic tab, where Local space was", async () => {
  const panel = await bootPanel();
  const bar = panel.html("ctxbar");
  assert.match(bar, /data-ent="system:30000142" data-ent-tab="traffic"/, bar);
  assert.equal(await panel.mention(bar, "system"), "system:30000142");
  assert.equal(panel.current().tab, "traffic");
  assert.ok(panel.requests.includes("api/bots?system=30000142"), "the traffic is that system's");
});

test("the Traffic tab counts what is in space, what is real and what is hostile", async () => {
  const panel = await traffic();
  const body = panel.html("inspbody");
  assert.ok(body.includes("In space <b>62</b>"));
  assert.ok(body.includes("Real ships on grid <b>4</b>"));
  assert.ok(body.includes("Docked <b>12</b>") && body.includes("not in Local"));
  assert.ok(body.includes("Pirates <b>3</b>") && body.includes("chip hostile"));
  assert.ok(body.includes("Gate camps <b>1</b>") && body.includes("Fights <b>1</b>"));
  assert.ok(body.includes("mining") && body.includes("<b>20</b>"), "the activity breakdown is drawn");
  assert.ok(body.includes("generation 41"), "and the snapshot is dated and numbered");
  assert.ok(!body.includes("undefined"));
});

test("a fight in the system names both sides, where it is and how to get to it", async () => {
  const body = (await traffic()).html("inspbody");
  assert.ok(body.includes("Fight in progress"));
  assert.ok(body.includes("5 attacking") && body.includes("2 defending"));
  assert.ok(body.includes("1 lost"), "and the losses so far");
  assert.ok(body.includes("Perold - Perimeter gate"), "with the gate it is on");
  assert.ok(body.includes("/population rescue"), "the distress beacon says how to reach it");
});

test("a flight card carries its job, its crew and its route, and its pilots open their fits", async () => {
  const panel = await traffic();
  const body = panel.html("inspbody");
  assert.ok(body.includes("Ishukone Mining"), "the card is titled by corporation");
  assert.ok(body.includes("Jita VII - Asteroid Belt 3"), "the belt it is working");
  assert.ok(body.includes("veldspar") && body.includes("cycling"), "and what it is taking out of it");
  assert.ok(body.includes("next step in 45s"), "the countdown to the next step");
  assert.ok(body.includes("Tomi Aren") && body.includes("Kesh Vaal"), "every pilot aboard");
  assert.ok(body.includes("4 trips") && body.includes("1 lost"), "and what each has done");
  assert.ok(body.includes("intra-system &middot; safe"), "the route and its risk band");
  assert.match(body, /data-ent="fleet:living_flight_1"/, "the flight ID opens the fleet");
  assert.match(body, /data-ent="pilot:a1" data-ent-tab="fit"/);
  assert.equal(await panel.mention(body, "pilot"), "pilot:a1");
  assert.ok(panel.requests.includes("api/fitdetail?actorID=a1"));
});

test("docked flights are folded away rather than mixed into Local", async () => {
  const body = (await traffic()).html("inspbody");
  const fold = body.indexOf('<details class="fold">');
  assert.ok(fold > 0, "there is a fold");
  assert.ok(body.indexOf("living_flight_2") > fold, "a docked flight is behind it");
  assert.ok(body.includes("12 docked pilots in 1 flights") && body.includes("not in your Local"));
});

test("an empty on-grid count is explained rather than left looking broken", async () => {
  const body = (await traffic({ bots: { totals: { ...localBots().totals, physicalPilots: 0 } } })).html("inspbody");
  assert.ok(body.includes("only materializes a flight when a player is on grid"));
});

test("a snapshot being written says so, and an old names.json says how to rebuild it", async () => {
  const mid = (await traffic({
    bots: { snapshot: { updatedAtMs: 1, ageMs: 500, generation: 42, status: "writing", complete: false, stale: false } },
  })).html("inspbody");
  assert.ok(mid.includes("mid-write") && mid.includes("may mix two generations"));
  assert.ok(mid.includes("Fight in progress"), "and the fights are still drawn under it");

  const old = (await traffic({ bots: { hullNamesLoaded: false } })).html("inspbody");
  assert.ok(old.includes("node build_names.js names.json"));
});

test("the Grid tab reads the acting character's ship and locks, and says whose grid it is", async () => {
  const fit = {
    online: true, available: true, inSpace: true,
    ship: { typeID: 621, typeName: "Caracal", slots: { high: [{ typeID: 1, typeName: "Heavy Missile Launcher II", online: true }] }, emptySlots: { high: 1 } },
    targets: [{ typeID: 587, typeName: "Rifter", pilotName: "Kest Oruun", npc: true, distanceMeters: 14_000, slots: {}, emptySlots: {} }],
  };
  const here = await bootPanel({ actorSystemID: PEROLD, fit });
  await here.open("system:" + PEROLD);
  await here.tab("grid");
  assert.ok(here.requests.includes("api/fit?characterID=" + ACTOR));
  const body = here.html("inspbody");
  assert.ok(body.includes("Caracal") && body.includes("your ship"));
  assert.ok(body.includes("Kest Oruun") && body.includes("14.0 km") && body.includes("NPC"));
  assert.ok(body.includes("Locked targets only") && body.includes("Ship Scanner"));
  assert.ok(!body.includes("is not in this system"));

  const away = await bootPanel({ actorSystemID: JITA, fit });
  await away.open("system:" + PEROLD);
  await away.tab("grid");
  assert.ok(away.html("inspbody").includes("<b>Rin Kado</b> is not in this system"), away.html("inspbody"));

  const docked = await bootPanel({ fit: { online: true, available: true, inSpace: false, reason: "Rin Kado is docked." } });
  await docked.open("system:" + PEROLD);
  await docked.tab("grid");
  assert.ok(docked.html("inspbody").includes("Rin Kado is docked."));
});

// ---- Fitting, moved: the pilot's Fit, Cargo and Pilot tabs -------------------
//
// The ring is markup, one box per slot placed by angle. An EMPTY slot is drawn
// as a box; a family wide enough to reach its neighbour tightens its step AND
// shrinks its boxes; and a doctrine that would not fit its hull says whose bug
// it is.

function caracal(overrides = {}) {
  return ship({
    typeID: 621, typeName: "Caracal", groupName: "Cruiser", shipName: "Watchman's Caracal",
    slots: {
      high: [
        { typeID: 2_929, typeName: "Heavy Missile Launcher II", online: true, chargeTypeID: 209, chargeName: "Scourge Fury", chargeQuantity: 40, damage: 0 },
        { typeID: 2_929, typeName: "Heavy Missile Launcher II", online: false, damage: 0.5 },
      ],
      med: [{ typeID: 578, typeName: "Large Shield Extender II", online: true, damage: 0 }],
      low: [],
    },
    emptySlots: { high: 3, med: 4, low: 4, rig: 3 },
    cargo: {
      available: true,
      holds: [{ key: "cargo", label: "Cargo hold", capacityM3: 450, usedM3: 120,
        items: [{ typeID: 209, typeName: "Scourge Fury Heavy Missile", quantity: 1_200, volumeM3: 36 }] }],
    },
    ...overrides,
  });
}

async function widened(shipOverrides) {
  const panel = await bootPanel({ fitdetail: (actorID) => ({ online: true, available: true, ship: caracal({ actorID, ...shipOverrides }) }) });
  await panel.open("pilot:a-1");
  await panel.nav("widen");
  return panel;
}

test("the widened Fit tab draws the hull, every fitted module and every empty slot", async () => {
  const body = (await widened()).html("inspbody");
  assert.ok(body.includes("Heavy Missile Launcher II"), "the fitted modules are on the ring");
  assert.ok(body.includes("Scourge Fury x40"), "with the charge each is loaded with");
  assert.ok(body.includes("(offline)"), "an offline module says so");
  assert.ok(body.includes("50% damaged"), "and a damaged one says how badly");
  // 2 fitted + 3 empty high, 1 + 4 med, 0 + 4 low, 0 + 3 rig = 17 boxes.
  assert.equal((body.match(/class="slot /g) || []).length, 17, "every slot on the hull is drawn");
  assert.equal((body.match(/ empty"/g) || []).length, 14);
  assert.ok(body.includes("No client art"), "and with no art it says why the ring draws names");
  assert.ok(!body.includes("undefined"));
});

test("a family wide enough to crowd its neighbour tightens and shrinks together", async () => {
  const roomy = (await widened({ slots: { high: [] }, emptySlots: { high: 8 } })).html("inspbody");
  assert.equal((roomy.match(/class="slot /g) || []).length, 8);
  assert.ok(!roomy.includes("--slotscale:"), "a hull inside the limit is left at the measured step");
  const crowded = (await widened({ slots: { high: [] }, emptySlots: { high: 12 } })).html("inspbody");
  assert.equal((crowded.match(/class="slot /g) || []).length, 12);
  assert.ok(crowded.includes("--slotscale:"), "the boxes are told to shrink with the step");
});

test("a doctrine that would not fit its hull says so, and whose bug it is", async () => {
  const body = (await widened({ fitError: "not enough powergrid" })).html("inspbody");
  assert.ok(body.includes("not enough powergrid"));
  assert.ok(body.includes("doctrine bug, not a display one"));
});

test("the Cargo tab draws the holds with what is in them and how full they are", async () => {
  const panel = await widened();
  await panel.tab("cargo");
  const cargo = panel.html("inspbody");
  assert.ok(cargo.includes("Cargo hold"));
  assert.ok(cargo.includes("Scourge Fury Heavy Missile"), "the contents are listed");
  assert.ok(/1.?200/.test(cargo), "with the quantity, however the locale groups it");
  assert.ok(/width:26\.7%/.test(cargo), "and the bar is filled to 120 of 450");
});

test("a pilot with nothing to read gives the server's reason", async () => {
  const panel = await bootPanel({ fitdetail: () => ({ online: true, available: true, ship: null, reason: "This pilot is docked." }) });
  await panel.open("pilot:a-1");
  assert.ok(panel.html("inspbody").includes("This pilot is docked."), panel.html("inspbody"));
});

test("the Pilot tab carries what Fitting's pilot card did: hull, class and the name on it", async () => {
  const panel = await widened();
  await panel.tab("pilot");
  const body = panel.html("inspbody");
  assert.ok(body.includes("Cruiser") && body.includes("Watchman's Caracal"), body);
  assert.ok(body.includes("Virtual. Everything above is real"), "and whose fit the fit is");
});

test("a pilot's teleport posts its system and names who moves; refusals are named", async () => {
  const panel = await bootPanel();
  await panel.open("pilot:a-1");
  assert.ok(panel.html("inspact").includes("Moves <b>Rin Kado</b> to <b>Perold</b>"), panel.html("inspact"));
  await panel.teleport();
  assert.deepEqual(panel.posts, [{
    route: "api/teleport",
    body: { characterID: ACTOR, systemID: PEROLD, anchorID: 0, flightID: "f-miner" },
  }]);

  const nobody = await bootPanel({ actor: null });
  await nobody.open("pilot:a-1");
  assert.ok(nobody.html("inspact").includes("Nobody is logged in."));
  await nobody.teleport();
  assert.equal(nobody.posts.length, 0, "and the press does nothing even if it is forced");

  const there = await bootPanel({ actorSystemID: PEROLD });
  await there.open("pilot:a-1");
  assert.ok(there.html("inspact").includes("Already in this system."));
});

test("MON-F6: periodic inspector polls throttle api/industry to 30 s while open and switch fetch at once", async () => {
  let now = 1_700_000_000_000;
  const panel = await bootPanel({ clock: () => now });
  const industryCalls = () => panel.requests.filter((u) => u === "api/industry").length;

  // Opening a corp inspector fetches api/industry at once.
  await panel.open("corp:" + CORP);
  assert.equal(industryCalls(), 1);
  assert.ok(panel.html("inspbody").includes("Perold V - Moon 1"));

  // Periodic ticks inside 30 s must not re-fetch api/industry.
  const pollTick = async () => {
    for (const timer of panel.intervals) timer.fn();
    await panel.settle();
  };
  now += 5_000;
  await pollTick();
  assert.equal(industryCalls(), 1, "5 s periodic poll skips api/industry");

  now += 24_999; // +29,999 ms total
  await panel.app.inspector.pollInspector(true);
  await panel.settle();
  assert.equal(industryCalls(), 1, "29.999 s periodic poll still skips api/industry");

  // At 30 s, periodic poll refreshes api/industry.
  now += 1; // +30,000 ms total
  await pollTick();
  assert.equal(industryCalls(), 2, "30 s periodic poll refreshes api/industry");

  // Switching tabs or opening another corp inside 30 s still fetches at once.
  now += 5_000;
  await panel.tab("fleets");
  await panel.tab("overview");
  assert.equal(industryCalls(), 3, "switching back to corp Overview fetches immediately");

  now += 5_000;
  await panel.open("corp:" + (CORP + 1));
  assert.equal(industryCalls(), 4, "opening another corp fetches immediately");

  // Non-industry routes keep polling on every periodic 5 s tick.
  await panel.open("pilot:a-1");
  const fitCallsBefore = panel.requests.filter((u) => u.startsWith("api/fitdetail")).length;
  now += 5_000;
  await panel.app.inspector.pollInspector(true);
  await panel.settle();
  assert.equal(panel.requests.filter((u) => u.startsWith("api/fitdetail")).length, fitCallsBefore + 1);
});

test("MON-F6 m5: periodic inspector retries api/industry after a failed fetch without waiting 30 s", async () => {
  let now = 1_700_000_000_000;
  let failNext = false;
  const panel = await bootPanel({
    clock: () => now,
    industry: () => (failNext ? { online: false, error: "bridge offline" } : INDUSTRY),
  });
  const industryCalls = () => panel.requests.filter((u) => u === "api/industry").length;

  await panel.open("corp:" + CORP);
  assert.equal(industryCalls(), 1);

  // At +10 s (goodAtMs is still < 30 s old), a non-periodic reopen fails -> sets prior.problem while keeping prior.good.
  now += 10_000;
  failNext = true;
  await panel.open("corp:" + CORP);
  assert.equal(industryCalls(), 2);

  // At +15 s (goodAtMs is only 15 s old, inside 30 s), periodic poll MUST retry because prior.problem is set.
  now += 5_000;
  failNext = false;
  await panel.app.inspector.pollInspector(true);
  await panel.settle();
  assert.equal(industryCalls(), 3, "failed fetch retries on the next 5 s periodic poll inside 30 s");
});

test("MON-F6 m6: periodic inspector keeps polling api/industry every 5 s while the server is down (running: false)", async () => {
  let now = 1_700_000_000_000;
  const savedOnly = { ...INDUSTRY, running: false };
  const panel = await bootPanel({ clock: () => now, industry: savedOnly });
  const industryCalls = () => panel.requests.filter((u) => u === "api/industry").length;

  await panel.open("corp:" + CORP);
  assert.equal(industryCalls(), 1);

  now += 5_000;
  await panel.app.inspector.pollInspector(true);
  await panel.settle();
  assert.equal(industryCalls(), 2, "server-down snapshot answer is not throttled to 30 s");
});
