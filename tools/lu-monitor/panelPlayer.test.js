"use strict";
/**
 * b23 O6: the player page (app/player.js), mounted as the browser runs it.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/panelPlayer.test.js
 *
 * Layout A (#561): top tabs, a status pill and line, a Debug button that asks first in the page's own
 * box. Market A (#558): traded items in the market-group tree with counts, the item's book without
 * owners or order IDs, a search that can also find untraded items, a Market pulse that closes and
 * stays closed. Killmails with on-grid kills and off-grid battles (contract v1), each opening the
 * full killmail. The sandbox options with their allowed ranges.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createFakeDocument, createFakeStorage, mountModules } = require("./panelDom.js");

const NOW = 1_800_000_000_000;

const SETTINGS = {
  ok: true, revision: "rev1", settings: [
    { id: "skillTrainingSpeed", label: "Skill training speed", value: 1, unit: "x", choices: [1, 2], minimum: 0.01,
      maximum: 1000, exclusiveMinimum: false, integer: false, allowed: "from 0.01 to 1,000", note: "n", locked: false },
    { id: "industryJobSpeedMultiplier", label: "Industry and science job speed", value: 1, unit: "x", choices: [1, 2],
      minimum: 0.1, maximum: 100, exclusiveMinimum: false, integer: false, allowed: "from 0.1 to 100", note: "n", locked: false },
    { id: "sandboxRatLootChanceMultiplier", label: "Rat loot chance", value: 1, unit: "x", choices: [1, 5], minimum: 0.5,
      maximum: 5, exclusiveMinimum: false, integer: false, allowed: "from 0.5 to 5", note: "n", locked: true },
    { id: "newCharacterStartingIsk", label: "New-player starting ISK", value: 2000000, unit: "ISK", choices: [2000000],
      minimum: 0, maximum: 1e12, exclusiveMinimum: false, integer: false, allowed: "from 0 to 1,000,000,000,000", note: "n", locked: false },
  ] };

// b26 #532: one killmail as /player/killmail answers it (no owner IDs).
const KILLMAIL = { ok: true, available: true, killID: 501, atMs: NOW - 60_000, systemName: "Jita", security: 0.95,
  victim: { kind: "player", name: "Pilot A", corporationName: "Corp A", shipTypeID: 587, shipName: "Rifter", damageTaken: 1000 },
  values: { hull: 1000, dropped: 300, destroyed: 1400, total: 1700 },
  fitting: { typeID: 587, typeName: "Rifter", slots: { high: [{ typeID: 3001, typeName: "200mm AutoCannon I", online: true,
    chargeTypeID: 178, chargeName: "EMP S", chargeQuantity: 80 }], med: [], low: [], rig: [], subsystem: [], service: [] },
    emptySlots: { high: 2, med: 3, low: 2, rig: 3, subsystem: 0, service: 0 } },
  slots: [{ key: "high", label: "High slots", items: [{ typeID: 3001, typeName: "200mm AutoCannon I", flag: 27, qtyDropped: 1,
    qtyDestroyed: 0, unitValue: 100, droppedValue: 100, destroyedValue: 0, contents: [] }] }],
  holds: [{ key: "cargo", label: "Cargo", items: [{ typeID: 3467, typeName: "Small Secure Container", flag: 5, qtyDropped: 0,
    qtyDestroyed: 1, unitValue: 10, droppedValue: 0, destroyedValue: 10,
    contents: [{ typeID: 34, typeName: "Tritanium", flag: 0, qtyDropped: 100, qtyDestroyed: 0, unitValue: 2, droppedValue: 200, destroyedValue: 0 }] }] }],
  attackers: [{ kind: "lu", name: "Aki Kisune", corporationName: "Guristas", shipTypeID: 17715, shipName: "Gila",
    weaponTypeID: 3001, weaponName: "200mm AutoCannon I", damageDone: 700, damagePercent: 70, finalBlow: true, topDamage: true },
  { kind: "npc", name: "Gila", factionName: "Guristas Pirates", shipTypeID: 17715, shipName: "Gila", damageDone: 300,
    damagePercent: 30, finalBlow: false, topDamage: false }],
  attackerCount: 2 };

// The Market (Figma draft, 15 Dec): the static group tree, one level per read, and an item's book.
const LEVELS = {
  0: { available: true, id: 0, name: "Market", path: [], groups: [{ id: 11, name: "Ammunition & Charges" }, { id: 4, name: "Ships" }], types: [] },
  11: { available: true, id: 11, name: "Ammunition & Charges", path: [{ id: 11, name: "Ammunition & Charges" }], groups: [{ id: 111, name: "Bombs" }], types: [] },
  111: { available: true, id: 111, name: "Bombs", path: [{ id: 11, name: "Ammunition & Charges" }, { id: 111, name: "Bombs" }], groups: [],
    types: [{ id: 34, name: "Concussion Bomb" }, { id: 35, name: "Electron Bomb" }] },
  4: { available: true, id: 4, name: "Ships", path: [{ id: 4, name: "Ships" }], groups: [], types: [{ id: 587, name: "Rifter" }] },
};
const NAMED = { 34: { id: 34, name: "Concussion Bomb", path: LEVELS[111].path }, 35: { id: 35, name: "Electron Bomb", path: LEVELS[111].path },
  587: { id: 587, name: "Rifter", path: LEVELS[4].path } };
const STATION = { stationID: 60003760, stationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant", systemID: 30000142, systemName: "Jita", security: 0.95 };
const BOOK = { ok: true, running: true, typeID: 34, typeName: "Concussion Bomb", regionID: 10000002, ageMs: 8000, basePrice: 5, volume: 0.01,
  counts: { sells: 2, buys: 1 },
  sells: [{ ...STATION, price: 143_700, volumeLeft: 1, volumeEntered: 1, minVolume: 1, range: "Station", seeded: true, expiresAtMs: NOW + 9_999_999 * 86_400_000 },
    { ...STATION, stationID: 60003761, stationName: "Jita IV - Moon 4 - Caldari Business Tribunal Bureau Offices", price: 1_301_000, volumeLeft: 20,
      volumeEntered: 20, minVolume: 1, range: "Station", seeded: false, expiresAtMs: NOW + 3 * 86_400_000 + 5 * 3_600_000 }],
  buys: [{ ...STATION, price: 2_000_000, volumeLeft: 1, volumeEntered: 1, minVolume: 1, range: "Region", seeded: false, expiresAtMs: NOW + 90 * 86_400_000 }] };
const HISTORY = { ok: true, running: true, typeID: 34, scope: "all regions", rows: [
  { day: "2026-11-01", low: 100, high: 120, average: 110, volume: 50, orders: 4 },
  { day: "2026-12-01", low: 105, high: 130, average: 115, volume: 70, orders: 6 },
  { day: "2026-12-14", low: 110, high: 140, average: 120, volume: 60, orders: 5 }] };
const CHARACTER = { online: true, character: { characterID: 90000001, characterName: "PLAUSH", balance: 1_000_000_000,
  portraitUrl: "http://127.0.0.1:26001/characters/90000001/portrait?size=128" } };
const KILLS = { ok: true, running: true, available: true, reason: "", serverTime: NOW, kind: "all", total: 2, page: 0, pages: 1, pageSize: 50,
  counts: { all: 2, grid: 1, offgrid: 1 }, retentionMs: 14 * 86_400_000,
  offgrid: { retentionMs: 30 * 86_400_000, oldestAtMs: NOW - 3 * 86_400_000, available: true },
  rows: [
    { kind: "grid", killID: 1, ref: null, atMs: NOW - 120_000, systemName: "Jita", security: 0.95,
      victim: { kind: "player", name: "Pilot A", corporationName: "Corp A", allianceName: null, shipTypeID: 587, shipName: "Rifter" },
      iskLost: 1_500_000, iskEstimate: false,
      finalBlow: { kind: "lu", name: "Pilot B", corporationName: "Corp B", allianceName: null, shipTypeID: 603, shipName: "Merlin" }, attackerCount: 3 },
    { kind: "offgrid", killID: null, ref: "enc-91:a-17", atMs: NOW - 600_000, systemName: "Rancer", security: 0.4,
      victim: { kind: "lu", name: "Zed Ora", corporationName: "Eastmark Defence", factionName: "Caldari State", shipTypeID: 598, shipName: "Breacher" },
      iskLost: 950_000, iskEstimate: true,
      finalBlow: { kind: "lu", name: "Wen Tal", corporationName: "Guristas raiding party", shipTypeID: 599, shipName: "Slasher" },
      attackerCount: 5, campaignName: "Siege of Rancer" }] };
const OFFGRID_KILLMAIL = { ok: true, available: true, source: "offgrid", killID: null, ref: "enc-91:a-17", atMs: NOW - 600_000,
  systemName: "Rancer", security: 0.4, campaignName: "Siege of Rancer",
  victim: { kind: "lu", name: "Zed Ora", corporationName: "Eastmark Defence", shipTypeID: 598, shipName: "Breacher", damageTaken: 0 },
  values: { hull: 400_000, dropped: 0, destroyed: 950_000, total: 950_000, estimate: true },
  fitting: { typeID: 598, typeName: "Breacher", slots: { high: [{ typeID: 3001, typeName: "200mm AutoCannon I", online: true }], med: [], low: [], rig: [], subsystem: [], service: [] },
    emptySlots: { high: 0, med: 1, low: 0, rig: 0, subsystem: 0, service: 0 } },
  slots: [{ key: "high", label: "High slots", items: [{ typeID: 3001, typeName: "200mm AutoCannon I", flag: 27, qtyDropped: 0, qtyDestroyed: 1,
    unitValue: 1000, droppedValue: 0, destroyedValue: 1000, contents: [] }] }],
  holds: [],
  attackers: [{ kind: "lu", name: "Wen Tal", corporationName: "Guristas raiding party", shipTypeID: 599, shipName: "Slasher",
    weaponTypeID: null, weaponName: null, damageDone: null, damagePercent: null, finalBlow: true, topDamage: false }],
  attackerCount: 5, attackersShown: 1, trimmed: false, noDamageRecord: true };


const SYSTEMS = [{ id: 30000142, name: "Jita" }, { id: 30002187, name: "Amarr" }];
const JITA_SPOT = { id: 30000142, name: "Jita" };
const AMARR_SPOT = { id: 30002187, name: "Amarr" };

// The page opens on the landing page; most tests start from the Market, one click in.
async function bootPlayer({ storage = createFakeStorage(), offline = false, home = false, where = null, hash = "", locationFails = false, settings = SETTINGS } = {}) {
  const { document, nodes, listeners } = createFakeDocument();
  const asked = [];
  const posts = [];
  const reloads = [];
  const intervals = [];
  let gate = null;   // a test may hold a read: async (url) => {}
  const context = {
    console, Math, Date: class extends Date { static now() { return NOW; } }, JSON, Number, String, Object, Array, Promise, Set, Map, RegExp, Error, URLSearchParams,
    setTimeout: (fn) => { fn(); return 0; }, clearTimeout() {}, setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; }, clearInterval: () => {}, setImmediate,
    encodeURIComponent, decodeURIComponent, localStorage: storage,
    document,
    window: { devicePixelRatio: 1 },
    location: { reload: () => reloads.push(1), hash },
    async fetch(url, options = {}) {
      const [route, search = ""] = String(url).split("?");
      const query = new URLSearchParams(search);
      if (gate) await gate(String(url));
      if (options.method === "POST") posts.push([route, JSON.parse(options.body)]);
      else asked.push(String(url));
      let body;
      if (offline && route.startsWith("api/player/")) body = { online: false, error: "The server is not running." };
      else if (route === "api/player/market/tree") body = LEVELS[query.get("group")] || { available: true, missing: true, groups: [], types: [], path: [] };
      else if (route === "api/player/market/type") body = BOOK;
      else if (route === "api/player/character") body = CHARACTER;
      else if (route === "api/player/market/history") body = HISTORY;
      else if (route === "api/player/market/types") {
        const q = String(query.get("q") || "").toLowerCase();
        body = { available: true, query: q, types: Object.values(NAMED).filter((type) => String(type.id) === q || type.name.toLowerCase().includes(q)) };
      }
      else if (route === "api/player/location") {
        if (locationFails) throw new Error("the location read failed");
        body = { online: true, systems: where ? [{ systemID: where.id, systemName: where.name }] : [] };
      }
      else if (route === "api/systems") {
        const q = String(query.get("q") || "").toLowerCase();
        body = { query: q, systems: SYSTEMS.filter((system) => system.name.toLowerCase().includes(q)) };
      }
      else if (route === "api/player/killmails") body = query.get("kind") === "offgrid" ? { ...KILLS, kind: "offgrid", total: 1, rows: [KILLS.rows[1]] } : KILLS;
      else if (route === "api/player/killmail") body = query.get("ref") ? OFFGRID_KILLMAIL : KILLMAIL;
      else if (route === "api/player/settings") body = options.method === "POST" ? { ...settings, applied: [{ id: "x", message: "Saved." }], refused: [] } : settings;
      else if (route === "api/player/features") body = { ok: true, revision: "f", settings: [] };
      else if (route === "api/art") body = { available: false, problem: "no client cache in this test", chrome: [] };
      else if (route === "api/map") {
        body = { systems: [[30000142, 10, 10, 0.95, 10000002, 1, "Jita", 0], [30002187, 20, 20, 1, 10000043, 2, "Amarr", 0]], edges: [], width: 100, height: 100,
          regions: [[10000002, 10, 10, 1, "The Forge"], [10000043, 20, 20, 1, "Domain"]] };
      } else body = { mode: "debug" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("player.js", context);
  const settle = async (times = 6) => { for (let i = 0; i < times; i += 1) await new Promise((r) => setImmediate(r)); };
  await settle();
  const fire = async (nodeID, type, target = {}, extra = {}) => {
    for (const handler of listeners.get(nodeID + ":" + type) || []) handler({ target, preventDefault() {}, ...extra });
    await settle();
  };
  if (!home) await fire("tabs", "click", button({ view: "market" }));
  return { app, document, setGate: (fn) => { gate = fn; }, asked, posts, reloads, intervals, settle, fire, storage, html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""), nodes };
}

// A click target whose closest(selector) finds it when the selector names one of its data-* keys.
const button = (data, extra = {}) => ({ ...extra, closest: (selector) => {
  const key = (selector.match(/data-([a-z]+)/) || [])[1];
  return key && data[key] !== undefined ? { dataset: data } : null;
} });

test("the page opens on the landing page, reads no market, and its doors and the map's tab lead on", async () => {
  const page = await bootPlayer({ home: true });
  assert.equal(page.app.player.view, "home");
  assert.equal(page.nodes.get("view-home").hidden, false);
  assert.ok(!page.asked.some((url) => url.startsWith("api/player/market")), page.asked.join(" "));
  assert.match(page.html("homestatus"), /ONLINE/);
  assert.match(page.html("homeage"), /read 0 s ago/);
  await page.fire("homedebug", "click");
  assert.equal(page.nodes.get("debugask").hidden, false, "the landing page's Debug button asks first too");
  await page.fire("debugno", "click");
  await page.fire("homenav", "click", button({ view: "atlas" }));
  assert.equal(page.app.player.view, "atlas");
  assert.match(page.html("statslist"), /<dt>Systems<\/dt><dd>2<\/dd>[\s\S]*<dt>Regions<\/dt><dd>2<\/dd>/);
  assert.match(page.html("mapstatus"), /ONLINE/);
  await page.fire("statsbtn", "click");
  assert.ok(page.nodes.get("mapstats").classList.contains("open"));
  await page.fire("mapnav", "click", button({ view: "home" }));
  assert.equal(page.app.player.view, "home");
  await page.fire("homenav", "click", button({ view: "market" }));
  assert.equal(page.app.player.view, "market");
  assert.match(page.html("mlist"), /data-mgroup="11"/);
});

test("#561 Layout A: the Market with the status pill and line; Debug asks first in the page's box", async () => {
  const page = await bootPlayer();
  assert.equal(page.app.player.view, "market");
  assert.match(page.html("status"), /Server online/);
  assert.equal(page.html("ctxtitle"), "Market");
  assert.match(page.html("ctxinfo"), /The Forge/);
  assert.match(page.html("ctxpoll"), /Updates every minute/);
  await page.fire("debugbtn", "click");
  assert.equal(page.nodes.get("debugask").hidden, false, "Debug opens the box, nothing else");
  await page.fire("debugno", "click");
  assert.equal(page.nodes.get("debugask").hidden, true);
  assert.deepEqual(page.posts, []);
  assert.deepEqual(page.reloads, []);
  await page.fire("debugbtn", "click");
  await page.fire("debugyes", "click");
  assert.deepEqual(page.posts, [["api/mode", { mode: "debug" }]]);
  assert.deepEqual(page.reloads, [1]);
});

test("#561: the status pill says when the server does not answer", async () => {
  const page = await bootPlayer({ offline: true });
  assert.match(page.html("status"), /Server offline/);
  assert.match(page.html("mlist"), /The server is not running/);
});

test("#561 Killmails: on-grid kills and off-grid battles, marked in words, with counts and the kind filter", async () => {
  const page = await bootPlayer();
  await page.fire("tabs", "click", button({ view: "kills" }));
  assert.equal(page.app.player.view, "kills");
  const table = page.html("killtable");
  for (const text of ["Pilot A", "Corp A", "Rifter", "1,500,000.00 ISK", "Pilot B", "Merlin", "2 min ago", "On grid", "Virtual kill",
    "Zed Ora", "Breacher", "Wen Tal", "+4 more", "Siege of Rancer", "&asymp;"]) assert.ok(table.includes(text), text);
  assert.match(table, /href="#kill=1"/);
  assert.match(table, /href="#killref=enc-91%3Aa-17"/);
  assert.match(page.html("ctxinfo"), /last 14 days.*<b>1<\/b> on-grid kills.*<b>1<\/b> virtual kills/);
  // Search and sorting are the server's, over every kept kill.
  await page.fire("killtools", "input", { id: "ksearch", value: "zed ora" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(page.asked.includes("api/player/killmails?page=0&q=zed%20ora"));
  await page.fire("killtable", "click", button({ ksort: "value" }));
  assert.ok(page.asked.includes("api/player/killmails?page=0&sort=value&q=zed%20ora"));
  assert.match(page.html("killtable"), /data-ksort="value">Value \(Dropped\)<span class="karrow">/);
});

test("#561: an off-grid battle opens the full killmail by its ref, says damage and drops are not simulated", async () => {
  const page = await bootPlayer();
  await page.fire("tabs", "click", button({ view: "kills" }));
  await page.fire("killtable", "click", button({ kill: "killref=enc-91%3Aa-17" }));
  await page.settle(8);
  assert.ok(page.asked.includes("api/player/killmail?ref=enc-91%3Aa-17"), page.asked.join(" "));
  const detail = page.html("killdetail");
  for (const text of ["Virtual kill", "Damage and drops are not simulated", "Zed Ora", "Breacher", "Siege of Rancer",
    "200mm AutoCannon I", "Involved (5)", "Showing 1 of 5 pilots", "Wen Tal", "Final blow", "&asymp; 950,000.00 ISK", 'class="kbox kfit"']) {
    assert.ok(detail.includes(text), `off-grid killmail shows ${text}`);
  }
  assert.doesNotMatch(detail, /Damage taken|<th>Weapon<\/th>|Share/);
});

test("O6: sandbox options show the allowed range, refuse out of range before sending, and lock fixed ones", async () => {
  const page = await bootPlayer();
  await page.fire("tabs", "click", button({ view: "sandbox" }));
  const html = page.html("settings");
  for (const text of ["Skill training speed", "Industry and science job speed", "Rat loot chance", "New-player starting ISK",
    "Allowed: from 0.5 to 5", "Allowed: from 0.1 to 100", "Allowed: from 0 to 1,000,000,000,000"]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /Fixed by the server/);
  assert.doesNotMatch(html, /faction|AI pilot|population/i);
  const { checkSettingInput } = page.app.player;
  assert.ok(checkSettingInput(SETTINGS.settings[1], "0.09").error, "industry below 0.1 is refused");
  assert.ok(checkSettingInput(SETTINGS.settings[1], "250").error, "industry above 100 is refused");
  assert.equal(checkSettingInput(SETTINGS.settings[1], "100").value, 100);
  assert.ok(checkSettingInput(SETTINGS.settings[2], "5.1").error);
  assert.equal(checkSettingInput(SETTINGS.settings[3], "2,500,000").value, 2_500_000);
  await page.fire("settings", "click", button({ setting: "skillTrainingSpeed", value: "2" }));
  assert.deepEqual(page.posts, [["api/player/settings", { expectedRevision: "rev1", changes: { skillTrainingSpeed: 2 } }]]);
  assert.match(page.html("settingsnotes"), /Saved\./);
});

test("b26 #532: a grid kill opens the full killmail -- ring, items by slot and hold, attackers -- and Back returns", async () => {
  const page = await bootPlayer();
  await page.fire("tabs", "click", button({ view: "kills" }));
  await page.fire("killtable", "click", button({ kill: "kill=501" }));
  await page.settle(8);
  assert.ok(page.asked.includes("api/player/killmail?id=501"));
  assert.equal(page.nodes.get("killlist").hidden, true);
  assert.equal(page.nodes.get("killdetail").hidden, false);
  const detail = page.html("killdetail");
  for (const text of ["Pilot A", "Rifter", "Jita", "High slots", "200mm AutoCannon I", "Cargo", "Small Secure Container",
    "Tritanium", "Aki Kisune", "LU pilot", "Final blow", "Top damage", "Guristas Pirates", "NPC", "70.0%", "1,700.00 ISK",
    'class="kbox kfit"', 'class="krack high"', 'title="200mm AutoCannon I (EMP S)"', "EMP S", "On grid", "Damage taken"]) {
    assert.ok(detail.includes(text), `killmail page shows ${text}`);
  }
  assert.doesNotMatch(detail, /not simulated/);
  await page.fire("killdetail", "click", button({ killback: "1" }));
  assert.equal(page.nodes.get("killlist").hidden, false);
  assert.equal(page.nodes.get("killdetail").hidden, true);
});

test("the ids and data attributes a gate script drives stay put (server gate, 18 Nov)", async () => {
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "player.html"), "utf8");
  for (const id of ["tab-market", "tab-kills", "tab-atlas", "tab-sandbox", "mregion", "mlist", "mq", "killtable", "debugbtn", "debugyes", "debugno", "debugask"]) {
    assert.match(html, new RegExp(`id="${id}"`), `player.html keeps #${id}`);
  }
  const page = await bootPlayer();
  assert.match(page.html("mlist"), /data-mgroup="11"/);
  await page.fire("view-market", "click", button({ mgroup: "11" }));
  await page.fire("view-market", "click", button({ mgroup: "111" }));
  assert.match(page.html("mlist"), /data-mtype="34"/);
  await page.fire("tabs", "click", button({ view: "kills" }));
  assert.match(page.html("killtable"), /<tr class="pick" data-kill="kill=1"/);
});

test("b29 review: the 5 s tick does not redraw the kill rows, and the search box is never redrawn", async () => {
  const page = await bootPlayer();
  await page.fire("tabs", "click", button({ view: "kills" }));
  page.nodes.get("killtable").innerHTML = "MARK-ROWS";
  await page.app.player.pollView(false);
  await page.settle();
  assert.equal(page.html("killtable"), "MARK-ROWS");
});

test("b29 final review: a kill row (or its ship link) that has the focus keeps it when the 30 s read redraws the rows", async () => {
  const page = await bootPlayer();
  await page.fire("tabs", "click", button({ view: "kills" }));
  const table = page.nodes.get("killtable");
  const old = { tagName: "TR", getAttribute: (name) => (name === "data-kill" ? "kill=1" : null) };
  const focused = [];
  const fresh = (tagName, key) => ({ tagName, getAttribute: (name) => (name === "data-kill" ? key : null), focus: (options) => focused.push([tagName, key, options]) });
  table.contains = (node) => node === old;
  table.querySelectorAll = () => [fresh("TR", "kill=2"), fresh("A", "kill=1"), fresh("TR", "kill=1")];
  page.document.activeElement = old;
  await page.app.player.pollKills(true);
  assert.deepEqual(focused.map((f) => f.slice(0, 2)), [["TR", "kill=1"]], "the same kill, the same kind of element");
  assert.equal(focused[0][2].preventScroll, true);
  // Focus somewhere else (the search box): nothing is stolen.
  focused.length = 0;
  page.document.activeElement = { tagName: "INPUT", getAttribute: () => null };
  await page.app.player.pollKills(true);
  assert.equal(focused.length, 0);
});

test("b29 review: a broken killref in the address says the link is not valid", async () => {
  const page = await bootPlayer();
  await page.fire("tabs", "click", button({ view: "kills" }));
  await page.fire("killtable", "click", button({ kill: "killref=%E0%A4%A" }));
  await page.settle(8);
  assert.match(page.html("killdetail"), /This killmail link is not valid/);
  assert.ok(!page.asked.some((url) => url.startsWith("api/player/killmail?")), "nothing is asked of the server");
});

test("Market: the static tree reads one level at a time, and only player routes", async () => {
  const page = await bootPlayer();
  const reads = page.asked.filter((url) => url.startsWith("api/"));
  assert.ok(reads.every((url) => url.startsWith("api/player/") || url === "api/map"), reads.join(" "));
  assert.ok(reads.includes("api/player/market/tree?group=0"), reads.join(" "));
  assert.match(page.html("mlist"), /data-mgroup="11"[\s\S]*Ammunition &amp; Charges/);
  assert.doesNotMatch(page.html("mlist"), /Concussion/, "groups start closed");
  await page.fire("view-market", "click", button({ mgroup: "11" }));
  assert.ok(page.asked.includes("api/player/market/tree?group=11"));
  assert.match(page.html("mlist"), /data-mgroup="111"/);
  await page.fire("view-market", "click", button({ mgroup: "111" }));
  assert.match(page.html("mlist"), /data-mtype="34"[^>]*data-mname="Concussion Bomb"/);
  assert.match(page.html("mlist"), /data-mstar="34"/, "every item row has its star");
  assert.equal(page.nodes.get("mregionname").textContent, "The Forge");
});

test("Market: an item opens its book -- Sellers over Buyers, jumps, expiry, the NPC SEEDED tag, no owner or order ID", async () => {
  const page = await bootPlayer();
  await page.fire("view-market", "click", button({ mtype: "34", mname: "Concussion Bomb", mgrp: "111" }));
  assert.ok(page.asked.includes("api/player/market/type?typeID=34&regionID=10000002"));
  const books = page.html("mbooks");
  assert.match(books, /<span>Sellers<\/span>[\s\S]*21 Available in Region from 2 Sellers/);
  assert.match(books, /<span>Buyers<\/span>[\s\S]*1 Needed in Region from 1 Buyer/);
  assert.match(books, /CHEAPEST: 143,700 ISK/);
  assert.match(books, /HIGHEST: 2,000,000 ISK/);
  for (const heading of ["Jumps", "Quantity", "Price", "Location", "Range", "Min.", "ISK / jump", "Expires in"]) assert.match(books, new RegExp(heading.replace(/[./]/g, "\\$&")));
  assert.match(books, /NPC SEEDED/);
  assert.equal((books.match(/NPC SEEDED/g) || []).length, 1, "only the seeded order is tagged");
  assert.match(books, /Never/, "a seeded order that never ends says so");
  assert.match(books, /3d 5h/);
  assert.match(books, /class="mk-row best-sell"/);
  assert.match(books, /class="mk-row best-buy"/);
  assert.match(page.html("mitemhead"), /src="icon\/34"/);
  assert.match(page.html("mitemhead"), /Ammunition &amp; Charges \/ Bombs/);
  assert.doesNotMatch(JSON.stringify(books), /owner|orderID|capped/i);
});

test("Market: the sort arrow shows only on the sorted column, price first, and a click moves it", async () => {
  const page = await bootPlayer();
  await page.fire("view-market", "click", button({ mtype: "34", mname: "Concussion Bomb", mgrp: "111" }));
  const arrows = (html) => (html.match(/mk-arrow/g) || []).length;
  assert.equal(arrows(page.html("mbooks")), 2, "price on each of the two tables");
  assert.match(page.html("mbooks"), /aria-sort="ascending"><button type="button" data-msort="sell:price"/);
  await page.fire("view-market", "click", button({ msort: "sell:quantity" }));
  assert.match(page.html("mbooks"), /aria-sort="ascending"><button type="button" data-msort="sell:quantity"/);
  assert.equal(arrows(page.html("mbooks")), 2, "still one arrow per table");
  await page.fire("view-market", "click", button({ msort: "sell:quantity" }));
  assert.match(page.html("mbooks"), /aria-sort="descending"><button type="button" data-msort="sell:quantity"/);
});

test("Market: the star saves an item (gold when saved), the Quickbar lists it, and a star there removes it", async () => {
  const storage = createFakeStorage();
  const page = await bootPlayer({ storage });
  await page.fire("view-market", "click", button({ mtype: "34", mname: "Concussion Bomb", mgrp: "111" }));
  assert.match(page.html("mitemhead"), /aria-pressed="false"/);
  await page.fire("view-market", "click", button({ mstar: "34" }));
  const kept = JSON.parse(storage.getItem("luMonitor.marketQuickbar"));
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, 34);
  assert.equal(kept[0].name, "Concussion Bomb");
  assert.ok(Array.isArray(kept[0].path), "the item keeps the group it sits in");
  assert.match(page.html("mitemhead"), /data-mstar="34" aria-pressed="true"/);
  await page.fire("view-market", "click", button({ mlist: "quick" }));
  assert.match(page.html("mlist"), /data-mtype="34"[\s\S]*aria-pressed="true"/);
  assert.match(page.html("mlisttabs"), /data-mlist="quick" aria-selected="true"/);
  await page.fire("view-market", "click", button({ mstar: "34" }));
  assert.equal(storage.getItem("luMonitor.marketQuickbar"), "[]");
  assert.match(page.html("mlist"), /Star an item to keep it here/);
});

test("Market: New Eden is a region of its own that reads every region's orders for the open item", async () => {
  const page = await bootPlayer();
  await page.fire("view-market", "click", button({ mtype: "34", mname: "Concussion Bomb", mgrp: "111" }));
  await page.fire("view-market", "click", button({ mregion: "0" }));
  assert.ok(page.asked.includes("api/player/market/type?typeID=34&regionID=0"));
  assert.equal(page.nodes.get("mregionname").textContent, "New Eden");
  assert.equal(page.nodes.get("mtitlerest").textContent, "MARKET");
  assert.match(page.html("mbooks"), /Available in New Eden from/);
  assert.equal(page.storage.getItem("luMonitor.marketRegion.v2"), "0");
});

test("Market: Price History replaces the Sellers heading and puts IBKR-style ranges under the chart", async () => {
  const page = await bootPlayer();
  await page.fire("view-market", "click", button({ mtype: "34", mname: "Concussion Bomb", mgrp: "111" }));
  await page.fire("view-market", "click", button({ mdetail: "history" }));
  const books = page.html("mbooks");
  assert.match(books, /<h3><span>Price History<\/span><\/h3>/);
  assert.doesNotMatch(books, /Sellers|Buyers|CHEAPEST/);
  assert.deepEqual([...books.matchAll(/data-mrange="([^"]+)"/g)].map((m) => m[1]), ["1M", "3M", "6M", "YTD", "1Y", "MAX"]);
  assert.match(books, /data-mrange="3M" aria-pressed="true"/);
  assert.match(books, /<svg/);
  await page.fire("view-market", "click", button({ mrange: "MAX" }));
  assert.match(page.html("mbooks"), /data-mrange="MAX" aria-pressed="true"/);
  await page.fire("view-market", "click", button({ mdetail: "market" }));
  assert.match(page.html("mbooks"), /<span>Sellers<\/span>/);
});

test("Market: More Services opens Station View, Inventory Pricer and Fit Finder as a window of their own; Back to Market (or Escape) returns", async () => {
  const page = await bootPlayer();
  await page.fire("view-market", "click", { id: "mservicesbtn", closest: (sel) => (sel === "#mservicesbtn" ? { id: "mservicesbtn" } : null) });
  assert.ok(page.nodes.get("mservices").classList.contains("open"));
  await page.fire("view-market", "click", button({ mservice: "station" }));
  assert.equal(page.nodes.get("mservicepage").hidden, false);
  assert.ok(page.nodes.get("view-market").classList.contains("service"), "the Market's own header, list and item panel step aside");
  assert.equal(page.nodes.get("mservicetitle").textContent, "Station View");
  assert.equal(page.nodes.get("mpane-station").hidden, false);
  assert.equal(page.nodes.get("mpane-pricer").hidden, true);
  assert.doesNotMatch(page.html("mitemtabs"), /Station View/, "no service tab beside Details and Groups");
  await page.fire("view-market", "click", button({ mservice: "pricer" }));   // another service replaces it
  assert.equal(page.nodes.get("mservicetitle").textContent, "Inventory Pricer");
  assert.equal(page.nodes.get("mpane-station").hidden, true);
  assert.equal(page.nodes.get("mpane-pricer").hidden, false);
  await page.fire("view-market", "click", button({ mtabclose: "1" }));
  assert.equal(page.nodes.get("mservicepage").hidden, true);
  assert.equal(page.nodes.get("view-market").classList.contains("service"), false, "back on the Market");
  await page.fire("view-market", "click", button({ mservice: "fit" }));
  assert.equal(page.nodes.get("mservicetitle").textContent, "Fit Finder");
  await page.fire("view-market", "keydown", { id: "x" }, { key: "Escape" });
  assert.equal(page.nodes.get("mservicepage").hidden, true, "Escape goes back too");
});

test("Market: Groups lists every item in the open item's group", async () => {
  const page = await bootPlayer();
  await page.fire("view-market", "click", button({ mtype: "34", mname: "Concussion Bomb", mgrp: "111" }));
  await page.fire("view-market", "click", button({ mtab: "groups" }));
  assert.equal(page.nodes.get("mpane-groups").hidden, false);
  const groups = page.html("mgroups");
  assert.match(groups, /Bombs[\s\S]*2 items/);
  assert.match(groups, /Concussion Bomb/);
  assert.match(groups, /Electron Bomb/);
});

test("Market: the character in the corner, and the hints go after ten seconds or when used", async () => {
  const page = await bootPlayer();
  assert.equal(page.nodes.get("charbox").hidden, false);
  assert.equal(page.nodes.get("charname").textContent, "PLAUSH");
  assert.equal(page.nodes.get("charwallet").textContent, "WALLET: 1,000,000,000 ISK");
  // The test clock runs timers at once, so both hints are already gone.
  assert.ok(page.nodes.get("mhintregion").classList.contains("gone"));
  assert.ok(page.nodes.get("mhintsystem").classList.contains("gone"));
  page.document.getElementById("mregionmenu").hidden = true;   // the page starts it hidden; the stub starts every node shown
  await page.fire("view-market", "click", { id: "mregionbtn", closest: (sel) => (sel === "#mregionbtn" ? { id: "mregionbtn" } : null) });
  assert.equal(page.storage.getItem("luMonitor.hintRegion"), "1", "using the region control is remembered");
  assert.equal(page.nodes.get("mregionmenu").hidden, false);
});

test("Market: rows are keyboard-usable -- Enter or Space opens a group, other keys do nothing", async () => {
  const page = await bootPlayer();
  const row = (data) => ({ dataset: data, closest: (selector) => {
    const key = (selector.match(/data-([a-z]+)/) || [])[1];
    return key && data[key] !== undefined ? { dataset: data } : null;
  } });
  await page.fire("view-market", "keydown", row({ mgroup: "11" }), { key: "Tab" });
  assert.doesNotMatch(page.html("mlist"), /data-mgroup="111"/);
  await page.fire("view-market", "keydown", row({ mgroup: "11" }), { key: "Enter" });
  assert.match(page.html("mlist"), /data-mgroup="111"/);
  await page.fire("view-market", "keydown", row({ mgroup: "11" }), { key: " " });
  assert.doesNotMatch(page.html("mlist"), /data-mgroup="111"/, "Space closes it again");
});

// ---- the region follows the player; a system search is New Eden; a region pick blanks the system box ----

const typeSystem = async (page, value) => {
  const box = page.nodes.get("mfrom");
  box.value = value;
  await page.fire("view-market", "input", box);
};
const enterSystem = async (page, value) => {
  const box = page.nodes.get("mfrom");
  box.value = value;
  await page.fire("view-market", "keydown", box, { key: "Enter" });
};
const regionName = (page) => page.nodes.get("mregionname").textContent;

test("Market region: opens on the region the player is in, and the system box shows where they are", async () => {
  const page = await bootPlayer({ where: AMARR_SPOT });
  assert.equal(regionName(page), "Domain");
  assert.equal(page.nodes.get("mfrom").value, "Amarr");
  assert.equal(page.storage.getItem("luMonitor.marketRegion.v2"), "10000043");
});

test("Market region: nobody logged in keeps The Forge and Jita, and a remembered region is not forced either way", async () => {
  const page = await bootPlayer({});
  assert.equal(regionName(page), "The Forge");
  assert.equal(page.nodes.get("mfrom").value, "Jita");
  const remembered = createFakeStorage();
  remembered.setItem("luMonitor.marketRegion.v2", "10000043");
  const again = await bootPlayer({ storage: remembered });
  assert.equal(regionName(again), "Domain", "with no player, what was chosen last time stays");
});

test("Market region: the player's region beats the remembered one and the address; with nobody logged in the address region stays", async () => {
  const remembered = createFakeStorage();
  remembered.setItem("luMonitor.marketRegion.v2", "10000043");
  const here = await bootPlayer({ storage: remembered, where: JITA_SPOT });
  assert.equal(regionName(here), "The Forge");
  const reloaded = await bootPlayer({ where: JITA_SPOT, hash: "#item=34&region=10000043" });
  assert.equal(regionName(reloaded), "The Forge", "a reload keeps the last region in the address, but the player is in The Forge");
  const nobody = await bootPlayer({ hash: "#item=34&region=10000043" });
  assert.equal(regionName(nobody), "Domain", "with no player the address region stays");
});

test("Market region: a place the star map does not know, or a failed location read, changes nothing and does not crash", async () => {
  const unknown = await bootPlayer({ where: { id: 31000005, name: "J123456" } });
  assert.equal(regionName(unknown), "The Forge");
  assert.equal(unknown.nodes.get("mfrom").value, "J123456", "the box still says where they are");
  const failed = await bootPlayer({ locationFails: true });
  assert.equal(regionName(failed), "The Forge");
  assert.equal(failed.nodes.get("mfrom").value, "Jita", "no location: Jita");
  const offline = await bootPlayer({ offline: true });
  assert.equal(regionName(offline).length > 0, true);
});

test("Market region: a system the person searches for moves the book to New Eden", async () => {
  const page = await bootPlayer({ where: JITA_SPOT });
  await page.fire("view-market", "click", button({ mtype: "34", mname: "Concussion Bomb", mgrp: "111" }));
  await enterSystem(page, "amarr");
  assert.equal(regionName(page), "New Eden");
  assert.equal(page.nodes.get("mfrom").value, "Amarr");
  assert.ok(page.asked.includes("api/player/market/type?typeID=34&regionID=0"));
  assert.equal(page.nodes.get("mfrom").classList.contains("invalid"), false);
});

test("Market region: typing a whole system name does the same, and typing it again does not read twice", async () => {
  const page = await bootPlayer({ where: JITA_SPOT });
  await page.fire("view-market", "click", button({ mtype: "34", mname: "Concussion Bomb", mgrp: "111" }));
  await typeSystem(page, "Amarr");   // nothing suggested yet: the lookup answers and takes it
  await page.settle();
  assert.equal(regionName(page), "New Eden");
  const reads = page.asked.filter((url) => url === "api/player/market/type?typeID=34&regionID=0").length;
  await enterSystem(page, "Amarr");
  assert.equal(page.asked.filter((url) => url === "api/player/market/type?typeID=34&regionID=0").length, reads, "the same system is not a new search");
});

test("Market region: a wrong system name goes red and changes neither the region nor the origin", async () => {
  const page = await bootPlayer({ where: AMARR_SPOT });
  await enterSystem(page, "Nowhere");
  const box = page.nodes.get("mfrom");
  assert.equal(box.classList.contains("invalid"), true);
  assert.equal(box.classList.contains("shake"), true);
  assert.equal(regionName(page), "Domain", "the region is left alone");
  await typeSystem(page, "Amar");   // typing again clears the red
  assert.equal(box.classList.contains("invalid"), false);
  await enterSystem(page, "   ");   // spaces only: nothing, no red, no crash
  assert.equal(box.classList.contains("invalid"), false);
  assert.equal(regionName(page), "Domain");
});

test("Market region: picking a region blanks the system box and counts jumps from where the player is", async () => {
  const page = await bootPlayer({ where: AMARR_SPOT });
  await enterSystem(page, "Jita");
  assert.equal(regionName(page), "New Eden");
  assert.equal(page.nodes.get("mfrom").value, "Jita");
  await page.fire("view-market", "click", button({ mregion: "10000002" }));
  assert.equal(regionName(page), "The Forge");
  assert.equal(page.nodes.get("mfrom").value, "", "the system box is blank");
  assert.equal(page.nodes.get("mfrom").classList.contains("invalid"), false);
  // Picking New Eden from the menu is a region pick too.
  await enterSystem(page, "Amarr");
  await page.fire("view-market", "click", button({ mregion: "0" }));
  assert.equal(page.nodes.get("mfrom").value, "");
  assert.equal(regionName(page), "New Eden");
});

test("Market region: leaving the blank system box empty fills in where the player is again", async () => {
  const page = await bootPlayer({ where: AMARR_SPOT });
  await page.fire("view-market", "click", button({ mregion: "10000002" }));
  assert.equal(page.nodes.get("mfrom").value, "");
  await page.fire("view-market", "focusout", page.nodes.get("mfrom"));
  assert.equal(page.nodes.get("mfrom").value, "Amarr");
  assert.equal(regionName(page), "The Forge", "and the region stays the one picked");
});

test("Market region: a region or system chosen before the location answers is not overridden when it arrives", async () => {
  const held = [];
  const page = await bootPlayer({ where: AMARR_SPOT, home: true });
  page.setGate(async (url) => { if (url === "api/player/location") await new Promise((release) => held.push(release)); });
  await page.fire("homenav", "click", button({ view: "market" }));
  await page.fire("view-market", "click", button({ mregion: "10000002" }));
  for (const release of held) release();
  await page.settle(12);
  assert.equal(regionName(page), "The Forge", "the person's pick stands");
  assert.equal(page.nodes.get("mfrom").value, "", "and the late answer does not refill the blank box");
});

test("Market region: picking regions and searching systems in a rush never throws or leaves a half state", async () => {
  const page = await bootPlayer({ where: AMARR_SPOT });
  const steps = [
    () => page.fire("view-market", "click", button({ mregion: "0" })),
    () => enterSystem(page, "Jita"),
    () => page.fire("view-market", "click", button({ mregion: "10000043" })),
    () => enterSystem(page, "???"),
    () => page.fire("view-market", "focusout", page.nodes.get("mfrom")),
    () => enterSystem(page, "Amarr"),
    () => page.fire("view-market", "click", button({ mregion: "10000002" })),
    () => page.fire("view-market", "click", button({ mregion: "99999999" })),   // a region that is not in the list
    () => enterSystem(page, ""),
  ];
  for (let round = 0; round < 3; round += 1) for (const step of steps) await step();
  await page.settle(12);
  assert.ok(["The Forge", "Domain", "New Eden"].includes(regionName(page)) || /^\d+$/.test(page.storage.getItem("luMonitor.marketRegion.v2")));
  assert.match(page.storage.getItem("luMonitor.marketRegion.v2"), /^\d+$/, "the saved region is always a number");
});

test("Market region: the dropdown lists New Eden (All Systems) first, and typing New Eden still finds it", async () => {
  const page = await bootPlayer({});
  assert.match(page.html("mregionlist"), /^<button[^>]*data-mregion="0"[^>]*>New Eden \(All Systems\)<\/button>/);
  assert.equal(page.nodes.get("mregionname").textContent === "New Eden (All Systems)", false, "the title keeps the short name");
  await page.fire("view-market", "input", { id: "mregionq", value: "new eden" });
  assert.match(page.html("mregionlist"), /New Eden \(All Systems\)/);
  await page.fire("view-market", "click", button({ mregion: "0" }));
  assert.equal(regionName(page), "New Eden");
});

test("Killmails: REFRESH KILLMAILS reads again at once and shows the time since the last refresh", async () => {
  const page = await bootPlayer();
  await page.fire("tabs", "click", button({ view: "kills" }));
  assert.equal(page.app.player.view, "kills");
  const before = page.asked.filter((url) => url.startsWith("api/player/killmails")).length;
  assert.ok(before >= 1);
  assert.match(page.nodes.get("krefreshage").textContent, /^Time since last refresh: \d+ seconds?$/);
  await page.fire("krefresh", "click");
  assert.equal(page.asked.filter((url) => url.startsWith("api/player/killmails")).length, before + 1, "a click reads at once, ignoring the 30 s pace");
});

test("the corner says Guest and Click to Login while nobody is logged in", async () => {
  const page = await bootPlayer({ offline: true });
  assert.equal(page.nodes.get("charname").textContent, "Guest");
  assert.equal(page.nodes.get("charwallet").textContent, "Click to Login");
  // The fake DOM drops attributes, so check the wiring: the page names the placeholder and the file exists.
  assert.ok(require("node:fs").readFileSync(require("node:path").join(__dirname, "app", "player.js"), "utf8").includes("app/playerGuest.webp"));
  assert.ok(require("node:fs").statSync(require("node:path").join(__dirname, "app", "playerGuest.webp")).size > 0);
  assert.equal(page.nodes.get("charbox").hidden, false);
  assert.ok(page.nodes.get("charbox").classList.contains("loggedout"));
});

// ---- C34-R1: Corp recruitment rate slider in PLAYER view Sandbox options ----
function playerSettingsWithRecruitment({ rate = 1, locked = false } = {}) {
  const monitor = require("../../server/src/_secondary/luMonitor/server").__testing;
  const config = require("../../server/src/config");
  const seams = {
    config: {
      skillTrainingSpeed: 1,
      playerCorpRecruitmentRate: rate,
      industryJobSpeedMultiplier: 1,
      sandboxRatLootChanceMultiplier: 1,
      newCharacterStartingIsk: 2_000_000,
      getConfigDefinitions: () => config.getConfigDefinitions(),
      getConfigStateSnapshot: () => ({ sources: locked ? { playerCorpRecruitmentRate: "env" } : {} }),
    },
  };
  return monitor.readPlayerSettings(seams);
}

test("C34-R1 page row 1+2: recruitment slider shows next to skill training, drags live to 2.5x, and saves via api/player/settings", async () => {
  const live = playerSettingsWithRecruitment({ rate: 1 });
  const page = await bootPlayer({ settings: live });
  await page.fire("tabs", "click", button({ view: "sandbox" }));
  const html = page.html("settings");
  const skillPos = html.indexOf("Skill training speed");
  const recPos = html.indexOf("Corporation recruitment rate");
  const indPos = html.indexOf("Industry and science job speed");
  assert.ok(skillPos >= 0 && recPos > skillPos && recPos < indPos, "recruitment sits right next to skill training speed");
  assert.match(html, /<label for="set-recruitmentRate">Corporation recruitment rate<\/label>/, "label tied to slider");
  assert.match(html, /<input type="range" id="set-recruitmentRate" data-slider="recruitmentRate" min="0\.5" max="10" step="0\.5" value="1" aria-valuetext="1x">/, html);
  assert.match(html, /<output class="now" id="set-val-recruitmentRate" for="set-recruitmentRate">1x<\/output>/);
  assert.match(html, /apply to join player corporations.*Applies at once/i, "plain sentence + when it applies");
  assert.match(html, /<button type="button" id="set-apply-recruitmentRate" data-apply="recruitmentRate" disabled>Apply<\/button>/);

  const aria = {};
  const sliderTarget = {
    value: "2.5",
    dataset: { slider: "recruitmentRate" },
    setAttribute(k, v) { aria[k] = v; },
    closest(s) { return s === "input[data-slider]" ? this : null; },
  };
  await page.fire("settings", "input", sliderTarget);
  assert.equal(page.nodes.get("set-val-recruitmentRate").textContent, "2.5x", "live readout shows 2.5x while dragging");
  assert.equal(aria["aria-valuetext"], "2.5x");
  assert.equal(page.nodes.get("set-apply-recruitmentRate").disabled, false, "Apply enables on drag");
  assert.equal(page.posts.length, 0, "dragging alone posts nothing");

  await page.fire("settings", "click", button({ apply: "recruitmentRate" }));
  assert.deepEqual(page.posts, [["api/player/settings", { expectedRevision: live.revision, changes: { recruitmentRate: 2.5 } }]]);
});

test("C34-R1 page row 3: out-of-range values below 0.5 or above 10 are refused before sending", async () => {
  const live = playerSettingsWithRecruitment({ rate: 1 });
  const page = await bootPlayer({ settings: live });
  const rec = live.settings.find((entry) => entry.id === "recruitmentRate");
  assert.ok(rec, "recruitmentRate is present in player settings");
  assert.ok(page.app.player.checkSettingInput(rec, "0.4").error, "0.4 refused");
  assert.ok(page.app.player.checkSettingInput(rec, "10.5").error, "10.5 refused");
  assert.equal(page.app.player.checkSettingInput(rec, "2.5").value, 2.5);
});

test("C34-R1 page row 4: saved 1.3 value is shown truly and never rounded or saved by opening or pressing Apply", async () => {
  const live = playerSettingsWithRecruitment({ rate: 1.3 });
  const page = await bootPlayer({ settings: live });
  await page.fire("tabs", "click", button({ view: "sandbox" }));
  const html = page.html("settings");
  assert.match(html, /<output class="now" id="set-val-recruitmentRate" for="set-recruitmentRate">1\.3x<\/output>/);
  assert.match(html, /<input type="range"[^>]*data-slider="recruitmentRate"[^>]*value="1\.3"/);
  assert.match(html, /<button type="button" id="set-apply-recruitmentRate" data-apply="recruitmentRate" disabled>Apply<\/button>/);
  assert.equal(page.posts.length, 0, "opening does not save");

  await page.fire("settings", "click", button({ apply: "recruitmentRate" }));
  assert.equal(page.posts.length, 0, "pressing Apply untouched does not round or save 1.3");
});

test("C34-R1 page row 5: env-overridden recruitment slider is locked, says why, disables controls, and ignores edits", async () => {
  const live = playerSettingsWithRecruitment({ rate: 3, locked: true });
  const page = await bootPlayer({ settings: live });
  await page.fire("tabs", "click", button({ view: "sandbox" }));
  const html = page.html("settings");
  const card = html.split('<div class="setting panel').find((part) => part.includes('data-slider="recruitmentRate"'));
  assert.ok(card, "recruitment slider card present");
  assert.match(card, /^ locked">/);
  assert.match(card, /Fixed by the server's start-up settings; it cannot be changed here\./);
  assert.match(card, /<input type="range"[^>]*data-slider="recruitmentRate"[^>]*disabled>/);
  assert.match(card, /<button type="button"[^>]*data-apply="recruitmentRate"[^>]*disabled>/);

  const sliderTarget = { value: "8", dataset: { slider: "recruitmentRate" }, closest(s) { return s === "input[data-slider]" ? this : null; } };
  await page.fire("settings", "input", sliderTarget);
  await page.fire("settings", "click", button({ apply: "recruitmentRate" }));
  assert.equal(page.posts.length, 0, "locked slider ignores drag and Apply");
});

test("C34-R1 page row 6: every other player setting card (skill training speed included) stays byte-equal", async () => {
  const EXPECTED_NEIGHBOURS_HTML =
    '<div class="setting panel"><h3><span>Skill training speed</span><span class="now">1x</span></h3>' +
    '<div class="note">n</div><div class="note">Allowed: from 0.01 to 1,000</div><div class="row">' +
    '<button type="button" class="chip" data-setting="skillTrainingSpeed" data-value="1" aria-pressed="true">1x</button>' +
    '<button type="button" class="chip" data-setting="skillTrainingSpeed" data-value="2" aria-pressed="false">2x</button>' +
    '<input id="set-skillTrainingSpeed" size="10" placeholder="Custom" aria-label="Custom value">' +
    '<button type="button" data-apply="skillTrainingSpeed">Apply</button></div></div>' +
    '<div class="setting panel"><h3><span>Industry and science job speed</span><span class="now">1x</span></h3>' +
    '<div class="note">n</div><div class="note">Allowed: from 0.1 to 100</div><div class="row">' +
    '<button type="button" class="chip" data-setting="industryJobSpeedMultiplier" data-value="1" aria-pressed="true">1x</button>' +
    '<button type="button" class="chip" data-setting="industryJobSpeedMultiplier" data-value="2" aria-pressed="false">2x</button>' +
    '<input id="set-industryJobSpeedMultiplier" size="10" placeholder="Custom" aria-label="Custom value">' +
    '<button type="button" data-apply="industryJobSpeedMultiplier">Apply</button></div></div>' +
    '<div class="setting panel locked"><h3><span>Rat loot chance</span><span class="now">1x</span></h3>' +
    '<div class="note">n</div><div class="note">Allowed: from 0.5 to 5</div>' +
    '<div class="note bad">Fixed by the server\'s start-up settings; it cannot be changed here.</div><div class="row">' +
    '<button type="button" class="chip" data-setting="sandboxRatLootChanceMultiplier" data-value="1" aria-pressed="true" disabled>1x</button>' +
    '<button type="button" class="chip" data-setting="sandboxRatLootChanceMultiplier" data-value="5" aria-pressed="false" disabled>5x</button>' +
    '<input id="set-sandboxRatLootChanceMultiplier" size="10" placeholder="Custom" aria-label="Custom value" disabled>' +
    '<button type="button" data-apply="sandboxRatLootChanceMultiplier" disabled>Apply</button></div></div>' +
    '<div class="setting panel"><h3><span>New-player starting ISK</span><span class="now">2,000,000 ISK</span></h3>' +
    '<div class="note">n</div><div class="note">Allowed: from 0 to 1,000,000,000,000</div><div class="row">' +
    '<button type="button" class="chip" data-setting="newCharacterStartingIsk" data-value="2000000" aria-pressed="true">2,000,000 ISK</button>' +
    '<input id="set-newCharacterStartingIsk" size="10" placeholder="Custom" aria-label="Custom value">' +
    '<button type="button" data-apply="newCharacterStartingIsk">Apply</button></div></div>';
  const page = await bootPlayer({ settings: SETTINGS });
  assert.strictEqual(page.app.player.settingsHtml(SETTINGS), EXPECTED_NEIGHBOURS_HTML);
});

test("C34-R2 player timer: 5 s refresh keeps #settings untouched while an input is focused, and refreshes once focus leaves", async () => {
  const live = playerSettingsWithRecruitment({ rate: 1 });
  const page = await bootPlayer({ settings: live });
  await page.fire("tabs", "click", button({ view: "sandbox" }));
  const settingsNode = page.nodes.get("settings");
  const focusedSlider = { tagName: "INPUT", id: "set-recruitmentRate" };
  settingsNode.contains = (candidate) => candidate === focusedSlider;
  page.document.activeElement = focusedSlider;

  // Replace innerHTML with a sentinel; a timer redraw would overwrite it.
  settingsNode.innerHTML = "<!-- kept-same-element -->";
  for (const timer of page.intervals) timer.fn();
  await page.settle();
  assert.equal(settingsNode.innerHTML, "<!-- kept-same-element -->",
    "5 s timer must not replace #settings while an input inside it is focused");

  // Once focus leaves the input, the next 5 s timer pass refreshes #settings.
  page.document.activeElement = null;
  for (const timer of page.intervals) timer.fn();
  await page.settle();
  assert.match(settingsNode.innerHTML, /data-slider="recruitmentRate"/,
    "after focus leaves, the next 5 s timer refreshes #settings");
});

test("C34-R2 mutant n1: player save clears settingsDraft so a later poll reflects the server value instead of stale draft", async () => {
  const live = playerSettingsWithRecruitment({ rate: 1 });
  const page = await bootPlayer({ settings: live });
  await page.fire("tabs", "click", button({ view: "sandbox" }));
  const slider = { value: "2.5", dataset: { slider: "recruitmentRate" }, setAttribute() {}, closest(s) { return s === "input[data-slider]" ? this : null; } };
  await page.fire("settings", "input", slider);
  assert.equal(page.nodes.get("set-val-recruitmentRate").textContent, "2.5x");

  // Save succeeds (mock returns live with rate 1); draft for recruitmentRate MUST be cleared so readout resets to server's 1x, not stuck on draft 2.5x.
  await page.fire("settings", "click", button({ apply: "recruitmentRate" }));
  assert.equal(page.posts.length, 1);
  assert.match(page.html("settings"), /<output class="now" id="set-val-recruitmentRate" for="set-recruitmentRate">1x<\/output>/,
    "cleared draft after save shows server value rather than stale draft 2.5x");
  assert.match(page.html("settings"), /<button type="button" id="set-apply-recruitmentRate" data-apply="recruitmentRate" disabled>Apply<\/button>/);
});
