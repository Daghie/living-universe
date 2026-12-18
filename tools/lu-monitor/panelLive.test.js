"use strict";
/**
 * The live layer, mounted as the browser runs it: the activity feed, the
 * watchlist, the Ctrl K palette, the Atlas's time bar and replay, and
 * Population's Doctrines view.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelLive.test.js
 *
 * The bridge side of /events and /doctrines is bridge_service.test.js; this
 * file proves what the page does with them, and that the watchlist costs no
 * request a workspace already made.
 */

const test = require("node:test");
const assert = require("node:assert");

const { clickMention, createFakeDocument, createFakeLocation, createFakeStorage, mountModules } = require("./panelDom.js");

// The page's objects come from another realm, so they are compared as text.
const refOf = (entry) => (entry ? entry.type + ":" + entry.id + (entry.tab ? "/" + entry.tab : "") : "none");

const JITA = 30_000_142;
const PEROLD = 30_002_659;
const CORP = 1_000_001;

function eventsAnswer(nowMs) {
  return {
    online: true, ok: true, available: true, cursor: nowMs - 60_000,
    sources: { loss: { available: true, reason: null } },
    events: [{
      atMs: nowMs - 60_000, kind: "loss", key: "loss:a-1:" + (nowMs - 60_000),
      text: "{0} of {2} lost a Rifter in {1}",
      refs: [
        { type: "pilot", id: "a-1", name: "Aiko Tan" },
        { type: "system", id: PEROLD, name: "Perold" },
        { type: "corp", id: CORP, name: "Guristas Production" },
        { type: "fleet", id: "f-miner", name: null },
      ],
    }, {
      atMs: nowMs - 120_000, kind: "hunt", key: "hunt:h-1:1",
      text: "{0}: stalking near {3}",
      refs: [
        { type: "hunt", id: "h-1", name: "Hunt by Guristas Production" },
        { type: "fleet", id: "f-hunter", name: null },
        { type: "corp", id: CORP, name: "Guristas Production" },
        { type: "system", id: PEROLD, name: "Perold" },
      ],
    }],
  };
}

const DOCTRINES = {
  online: true, ok: true, available: true, total: 2, flagged: 1, ageMs: 0,
  checks: { weaponSize: { available: true, reason: null }, hullNumbers: { available: true, reason: null } },
  pilotCounts: { available: false, reason: "The population walk the bridge caches counts roles, factions and systems, not doctrines." },
  doctrines: [
    { doctrineID: "rupture_skirmish", catalog: "traffic", name: "rupture_skirmish", hullName: "Rupture",
      hullClass: "Cruiser", hullTypeID: 629, pilotCount: null,
      lint: [{ rule: "weapon-size", message: "Hull is a Cruiser, which mounts medium weapons; 3x 125mm Gatling AutoCannon II are small turrets" }] },
    { doctrineID: "rifter_roam", catalog: "traffic", name: "rifter_roam", hullName: "Rifter",
      hullClass: "Frigate", hullTypeID: 587, pilotCount: null, lint: [] },
  ],
};

const CONTRACTS = {
  available: true, nowMs: 1, dbPath: "-", namesLoaded: true, message: null,
  contracts: [{
    contractID: "hc-1", serial: 1, crewName: "Venture Crew #1", stateLabel: "Active", orderLabel: "Mining",
    isActive: true, state: "active", order: "support_mining",
    crew: { alive: 3, total: 4, hullLosses: 0, members: [] },
    location: { currentSystem: { id: PEROLD, name: "Perold", security: 0.3 } },
  }],
};

async function bootPanel({ storage = createFakeStorage(), conflicts = null, events = null, contracts = CONTRACTS } = {}) {
  const { document, nodes, listeners } = createFakeDocument();
  const location = createFakeLocation("");
  const requests = [];
  const state = {
    events: events || ((url) => eventsAnswer(Date.now())),
    conflicts: conflicts || { online: true, ok: true, available: true, encounters: [] },
  };
  const context = {
    console, Date, Math, JSON, URL, URLSearchParams,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    document,
    localStorage: storage,
    window: { devicePixelRatio: 1, addEventListener() {}, location },
    location,
    navigator: { userAgent: "node" },
    async fetch(url, init) {
      const text = String(url);
      const route = text.split("?", 1)[0];
      if (init && init.method === "POST") {
        return { ok: true, status: 200, async json() { return { online: true, success: true, message: "Teleported." }; } };
      }
      requests.push(text);
      const body = route === "api/events" ? state.events(text)
        : route === "api/conflicts" ? state.conflicts
          : route === "api/doctrines" ? DOCTRINES
            : route === "api/contracts" ? contracts
              : route === "api/pilots" ? {
                online: true, available: true, matched: 2, pages: 1,
                facets: { roles: [], corporations: [], hullGroups: [] },
                pilots: [
                  { actorID: "a-7", name: "Kest Oruun", doctrineID: "rupture_line", shipLabel: "Rupture", systemID: PEROLD },
                  { actorID: "a-8", name: "Sabe Varn", doctrineID: "rupture_skirmish", shipLabel: "Rupture", systemID: PEROLD },
                ],
              }
                : route === "api/fleets" ? { online: true, available: true, fleets: [] }
                  : route === "api/territory" ? {
                    online: true, available: true, windowMs: 6 * 3_600_000, halfLifeMs: 3_600_000,
                    eventWeights: { loss: 3, sighting: 2, threat: 2, hunt: 1 }, areas: [], hunts: [], territories: [],
                  }
                    : route === "api/art" ? { available: false, chrome: [] }
                      : route === "api/hiring"
                        ? { online: true, pilots: [{ characterID: 9001, characterName: "Rin Kado", systemID: JITA }] }
                        : { available: false, reason: "not in this test" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);
  const settle = async (times = 6) => {
    for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();
  return {
    app, nodes, listeners, requests, storage, state, settle,
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    hidden: (id) => Boolean(nodes.get(id) && nodes.get(id).hidden),
    click(id, matches) {
      for (const handler of listeners.get(id + ":click") || []) {
        handler({ target: { id: "", closest: (selector) => matches[selector] || null }, stopPropagation() {} });
      }
    },
  };
}

// ---- the watchlist ----

test("a watched entity survives a reload, and a watched system with a fight turns red", async () => {
  const storage = createFakeStorage();
  const first = await bootPanel({ storage });
  first.app.inspector.openEntity("system", String(PEROLD), "", "Perold");
  await first.settle();
  assert.match(first.html("insphead"), /data-watch-toggle="system:30002659"/);
  first.click("insp", { "[data-watch-toggle]": { dataset: { watchToggle: "system:" + PEROLD } } });
  await first.settle();
  assert.match(first.html("insphead"), /Watching/, "the button says it is on");
  assert.ok(JSON.parse(storage.getItem("luMonitor.watch")).some((entry) => entry.id === String(PEROLD)));

  const second = await bootPanel({
    storage,
    conflicts: { online: true, ok: true, available: true,
      encounters: [{ encounterID: "LUC-1", systemID: PEROLD, shipCount: 6, phase: "active" }] },
  });
  const chips = second.html("watchbar");
  assert.ok(!second.hidden("watchbar"));
  assert.match(chips, /class="wchip alert"/, chips);
  assert.match(chips, /fight, 6 ships/);
  assert.match(chips, /data-ent="system:30002659"/, "a chip opens its entity");
  // The chip's one read is /api/conflicts, and nothing else was asked for it.
  assert.ok(second.requests.includes("api/conflicts"));

  second.click("watchbar", { "[data-watch-remove]": { dataset: { watchRemove: "system:" + PEROLD } } });
  assert.deepStrictEqual(JSON.parse(storage.getItem("luMonitor.watch")), []);
  assert.ok(second.hidden("watchbar"));
});

test("the watchlist takes the workspace's own read rather than asking again", async () => {
  const storage = createFakeStorage({ "luMonitor.watch": JSON.stringify([{ type: "crew", id: "hc-1", name: "Venture Crew #1" }]) });
  const panel = await bootPanel({ storage });
  panel.requests.length = 0;
  await panel.app.shell.poll();
  await panel.app.watch.pollWatch();
  assert.strictEqual(panel.requests.filter((url) => url === "api/contracts").length, 1,
    "My crews read the contracts, and the chip reused that read");
  assert.match(panel.html("watchbar"), /Active · Mining/);
  // Nothing watched needs the fights or the fleets, so neither was read.
  assert.ok(!panel.requests.includes("api/conflicts"));
  assert.ok(!panel.requests.some((url) => url.startsWith("api/fleets")));
});

test("a watched entity named in a recent loss is an alert", async () => {
  const storage = createFakeStorage({ "luMonitor.watch": JSON.stringify([{ type: "pilot", id: "a-1", name: "Aiko Tan" }]) });
  const panel = await bootPanel({ storage });
  assert.match(panel.html("watchbar"), /class="wchip alert"/);
  assert.match(panel.html("watchbar"), /1 loss/);
});

test("the watchlist refuses a thirteenth pin rather than dropping one", async () => {
  const twelve = Array.from({ length: 12 }, (_, index) => ({ type: "system", id: String(30_000_001 + index), name: "S" + index }));
  const storage = createFakeStorage({ "luMonitor.watch": JSON.stringify(twelve) });
  const panel = await bootPanel({ storage });
  assert.strictEqual(panel.app.watch.toggleWatch("system", String(JITA), "Jita"), "full");
  assert.strictEqual(JSON.parse(storage.getItem("luMonitor.watch")).length, 12);
  assert.match(panel.app.watch.watchButtonMarkup("system", String(JITA)), /disabled/);
});

// ---- the feed ----

test("feed rows open their subjects, and a dropped bridge keeps the rows with their age", async () => {
  const panel = await bootPanel();
  const list = panel.html("feedlist");
  assert.match(list, /Aiko Tan/);
  assert.ok(panel.requests.includes("api/events?limit=500"), "the first read asks for the ring's depth");
  clickMention(panel.listeners, list, "pilot");
  await panel.settle();
  assert.strictEqual(refOf(panel.app.inspector.inspectorCurrent()), "pilot:a-1");

  panel.state.events = () => ({ online: false, error: "the server is not running" });
  await panel.app.feed.pollFeed();
  assert.ok(panel.requests.some((url) => /^api\/events\?since=\d+&limit=200$/.test(url)),
    "later reads ask only for what is newer than the cursor");
  assert.match(panel.html("feedlist"), /Aiko Tan/, "the rows stay");
  assert.match(panel.html("feedhead"), /The bridge is down/);
  assert.match(panel.html("feedhead"), /Showing the last events, read .* ago/);
});

test("the feed's filters narrow it, and watched-only shows only what is watched", async () => {
  const panel = await bootPanel();
  panel.click("feed", { "[data-feedfilter]": { dataset: { feedfilter: "hunts" } } });
  assert.doesNotMatch(panel.html("feedlist"), /Aiko Tan/);
  assert.match(panel.html("feedlist"), /Hunt by Guristas Production/);
  panel.click("feed", { "[data-feedfilter]": { dataset: { feedfilter: "all" } } });
  panel.click("feed", { "[data-feedwatched]": {} });
  assert.match(panel.html("feedlist"), /Nothing has happened to anything you are watching/);
  panel.app.watch.toggleWatch("fleet", "f-miner", "Mining wing");
  panel.app.feed.renderFeed();
  assert.match(panel.html("feedlist"), /Aiko Tan/, "the loss names the watched fleet");
  panel.click("feed", { "[data-feedtoggle]": {} });
  assert.strictEqual(panel.storage.getItem("luMonitor.feed.open"), "0", "collapsing is remembered");
});

// ---- the palette ----

test("Ctrl K opens the palette, and its pilot search goes to /api/pilots?q=", async () => {
  const panel = await bootPanel();
  const press = (event) => {
    for (const handler of panel.listeners.get("document:keydown") || []) {
      handler({ preventDefault() {}, target: {}, ...event });
    }
  };
  press({ key: "k", ctrlKey: true });
  assert.ok(!panel.hidden("palette"));
  press({ key: "Escape" });
  assert.ok(panel.hidden("palette"), "Escape closes it");
  press({ key: "k", ctrlKey: true });
  assert.ok(!panel.hidden("palette"));
  panel.app.palette.setPaletteQuery("sabe");
  await panel.app.palette.searchPilots("sabe");
  assert.ok(panel.requests.includes("api/pilots?q=sabe&limit=8"), panel.requests.join("\n"));
  const results = panel.html("palres");
  assert.match(results, /Sabe Varn/);
  assert.match(results, /Watch Kest Oruun|Watch Sabe Varn/, "the top result carries its actions");
  const index = /data-palitem="(\d+)"[^>]*>Sabe Varn/.exec(results);
  assert.ok(index, results);
  panel.app.palette.activatePaletteItem(index[1]);
  await panel.settle();
  assert.ok(panel.hidden("palette"), "choosing closes it");
  assert.strictEqual(panel.app.inspector.inspectorCurrent().id, "a-8");
});

// ---- Population -> Doctrines ----

test("the Doctrines view lists the lint, says pilots are not counted, and a row opens a pilot flying it", async () => {
  const panel = await bootPanel();
  panel.app.shell.selectTab("population");
  await panel.app.population.selectPopulationView("doctrines");
  await panel.settle();
  assert.ok(panel.requests.includes("api/doctrines"));
  const table = panel.html("dwrap");
  assert.match(table, /3x 125mm Gatling AutoCannon II are small turrets/);
  assert.match(table, /sizes match/);
  assert.match(table, /not counted/);
  assert.doesNotMatch(table, /<td class="num">0<\/td>/, "a pilot count is never drawn as zero");
  assert.match(panel.html("dnote"), /not doctrines/);

  // Read once per page: the server walks the catalogs once per run.
  await panel.app.population.pollPopulation();
  assert.strictEqual(panel.requests.filter((url) => url === "api/doctrines").length, 1);

  assert.strictEqual(await panel.app.population.openDoctrinePilot("rupture_skirmish"), true);
  await panel.settle();
  assert.ok(panel.requests.includes("api/pilots?q=Rupture&limit=250"));
  assert.strictEqual(refOf(panel.app.inspector.inspectorCurrent()), "pilot:a-8/fit",
    "the Rupture flying the skirmish fit, not the first Rupture");
  assert.strictEqual(await panel.app.population.openDoctrinePilot("rifter_roam"), false);
  assert.match(panel.html("dnote"), /Nobody among the first 250 pilots in a Rifter flies rifter_roam/);
});

// ---- the Atlas's time bar and replay ----

test("replay recomputes heat from the published weights and half-life", async () => {
  const panel = await bootPanel();
  const now = 1_770_000_000_000;
  const settings = { windowMs: 6 * 3_600_000, halfLifeMs: 3_600_000, eventWeights: { loss: 3, hunt: 1 } };
  const events = [
    { atMs: now - 3_600_000, kind: "loss", key: "l1", refs: [{ type: "system", id: PEROLD }] },
    { atMs: now - 60_000, kind: "hunt", key: "h1a", refs: [{ type: "hunt", id: "h-1" }, { type: "system", id: JITA }] },
    { atMs: now - 30_000, kind: "hunt", key: "h1b", refs: [{ type: "hunt", id: "h-1" }, { type: "system", id: JITA }] },
    { atMs: now - 7 * 3_600_000, kind: "loss", key: "old", refs: [{ type: "system", id: JITA }] },
    { atMs: now - 10_000, kind: "crew", key: "c", refs: [{ type: "system", id: JITA }] },
  ];
  const areas = panel.app.timebar.replayHeatAt(now, events, settings);
  const byID = Object.fromEntries(areas.map((area) => [area.systemID, area.weight]));
  assert.ok(Math.abs(byID[PEROLD] - 1.5) < 1e-9, "a loss one half-life old is worth half its weight");
  // One hunt counted once, at its first step; the old loss is outside the
  // window and a crew event has no weight.
  assert.ok(Math.abs(byID[JITA] - Math.pow(0.5, 60_000 / 3_600_000)) < 1e-9, String(byID[JITA]));
  assert.strictEqual(panel.app.timebar.replayHeatAt(now - 8 * 3_600_000, events, settings).length, 0,
    "before anything happened there is no heat");
  // Two hours ago the seven-hour-old loss was inside the six-hour window.
  assert.strictEqual(panel.app.timebar.replayHeatAt(now - 7_200_000, events, settings)
    .map((area) => area.systemID).join(","), String(JITA));
});

async function bootTimebar() {
  const panel = await bootPanel();
  panel.app.shell.selectTab("atlas");
  await panel.settle(10);
  const fire = async (type, matches, extra = {}) => {
    const key = type.startsWith("document:") ? type : "atlastime:" + type;
    for (const handler of panel.listeners.get(key) || []) {
      handler({ target: { closest: (selector) => matches[selector] || null }, preventDefault() {}, ...extra });
    }
    await panel.settle();
  };
  return { ...panel, fire };
}

test("the time bar plots the feed across the activity window and says what does not replay", async () => {
  const panel = await bootTimebar();
  const bar = panel.html("atlastime");
  assert.match(bar, /half-life 01:00:00/, bar);
  assert.match(bar, /class="ev k-loss"/);
  assert.match(bar, /data-replay="play"/);
  assert.ok(!bar.includes('data-replay="live"'), "live already, so there is no way back to it");
  assert.match(bar, /Positions are not recorded/);
});

test("play runs from the window's start, pause holds the head, and Live puts the server's heat back", async () => {
  const panel = await bootTimebar();
  const timebar = panel.app.timebar;
  const settings = panel.app.territoryMap.territoryActivitySettings();
  const before = Date.now();
  await panel.fire("click", { "[data-replay]": { dataset: { replay: "play" } } });
  assert.strictEqual(timebar.replayPlaying, true);
  assert.ok(timebar.replayAtMs >= before - settings.windowMs && timebar.replayAtMs < before - settings.windowMs + 5_000,
    "play from live starts at the window's start");
  assert.strictEqual(panel.app.territoryMap.territoryLayerOn("heat"), true, "the heat layer is what replays");
  assert.match(panel.html("atlastime"), /data-replay="pause"/);

  await panel.fire("click", { "[data-replay]": { dataset: { replay: "pause" } } });
  const held = timebar.replayAtMs;
  assert.strictEqual(timebar.replayPlaying, false);
  assert.ok(held > 0, "pausing keeps the replayed moment");
  const bar = panel.html("atlastime");
  assert.match(bar, /data-replay="play"/);
  assert.match(bar, /data-replay="live"/);
  assert.match(bar, /class="head"/);

  await panel.fire("click", { "[data-replay]": { dataset: { replay: "live" } } });
  assert.strictEqual(timebar.replayAtMs, 0);
  assert.ok(!panel.html("atlastime").includes('class="head"'));
});

test("dragging the scrubber seeks and pauses, and follows the pointer until it is let go", async () => {
  const panel = await bootTimebar();
  const timebar = panel.app.timebar;
  const settings = panel.app.territoryMap.territoryActivitySettings();
  await panel.fire("click", { "[data-replay]": { dataset: { replay: "play" } } });
  // The stub's track is 1280 px wide from x = 0.
  const scrub = { "[data-scrub]": { dataset: { scrub: "1" } } };
  await panel.fire("pointerdown", scrub, { clientX: 640 });
  assert.strictEqual(timebar.replayPlaying, false, "dragging pauses");
  const half = Date.now() - settings.windowMs / 2;
  assert.ok(Math.abs(timebar.replayAtMs - half) < 5_000, String(timebar.replayAtMs - half));

  await panel.fire("document:pointermove", {}, { clientX: 320 });
  const quarter = Date.now() - settings.windowMs * 0.75;
  assert.ok(Math.abs(timebar.replayAtMs - quarter) < 5_000, "the head follows the drag");

  await panel.fire("document:pointerup", {});
  const held = timebar.replayAtMs;
  await panel.fire("document:pointermove", {}, { clientX: 1200 });
  assert.strictEqual(timebar.replayAtMs, held, "a pointer that let go moves nothing");

  // A press on a tick is a click on the tick, not a drag.
  await panel.fire("pointerdown", { "[data-tick]": { dataset: { tick: "x" } }, ...scrub }, { clientX: 100 });
  assert.strictEqual(timebar.replayAtMs, held);
});

test("a tick's hover card names what happened, when, where and to whom; a click opens its subject", async () => {
  const panel = await bootTimebar();
  const loss = panel.app.feed.feedEvents().find((event) => event.kind === "loss");
  await panel.fire("mouseover", { "[data-tick]": { dataset: { tick: loss.key } }, "[data-scrub]": {} });
  const card = (panel.html("atlastime").match(/<div class="tcard"[^>]*>(.*?)<\/div><\/div>/) || [])[1] || "";
  assert.match(card, /<b>Loss<\/b> \d\d:\d\d:\d\d &middot; Perold/, card);
  assert.match(card, /Aiko Tan, Guristas Production/, card);
  assert.match(panel.html("atlastime"), /class="ev k-loss on"/, "the tick under the pointer is lit");

  await panel.fire("mouseover", {});
  assert.ok(!panel.html("atlastime").includes("tcard"), "leaving the track takes the card away");

  panel.app.shell.selectTab("conflict");
  await panel.fire("click", { "[data-tick]": { dataset: { tick: loss.key } } });
  const open = panel.app.inspector.inspectorCurrent();
  assert.strictEqual(open.type + ":" + open.id, "pilot:a-1", "the subject is the sentence's first entity");
  assert.strictEqual(panel.app.shell.tab, "atlas", "and the map flies there");
});
