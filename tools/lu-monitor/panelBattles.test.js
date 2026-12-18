"use strict";
/**
 * Battles: the Conflict workspace's list and the inspector's report, mounted as
 * the browser runs them.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelBattles.test.js
 *
 * A battle is a row that opens a report; the report is two sides of pilots; and
 * moving a group to the other side recomputes both sides' totals on the page
 * without asking the server again.
 */

const test = require("node:test");
const assert = require("node:assert");

const { clickMention, createFakeDocument, mountModules } = require("./panelDom.js");

const NOW = 1_770_000_000_000;
const MINUTE = 60_000;

function side(which, names, shipsLost, iskLost, damageDone, efficiency) {
  return { side: which, groups: names.map((name, index) => "g" + which + index), names, shipsLost, iskLost,
    damageDone, pilots: names.length, efficiency };
}

function summary(overrides = {}) {
  return {
    battleID: "g101", kind: "grid", systemID: 30002659, systemName: "Perold", security: 0.3,
    startMs: NOW - 20 * MINUTE, endMs: NOW - 5 * MINUTE, shipsLost: 3, iskLost: 400_000_000, pilotCount: 5,
    valueBasis: "killmail", damageKnown: true, unsplitKills: 0, encounterID: null,
    sides: [side(0, ["Red Corp", "Green Corp"], 1, 100_000_000, 9000, 0.75),
      side(1, ["Blue Corp"], 2, 300_000_000, 4000, 0.25)],
    ...overrides,
  };
}

function battlesPayload() {
  return {
    online: true, ok: true, available: true, serverTime: NOW, total: 2,
    battles: [
      summary(),
      summary({ battleID: "eLUC-7", kind: "offgrid", systemID: 30000144, systemName: "Perimeter", security: 0.9,
        valueBasis: "hull", damageKnown: false, campaignName: "Border raid", shipsLost: 4, iskLost: 8_000_000,
        sides: [side(0, ["State Protectorate"], 3, 6_000_000, null, 0.25),
          side(1, ["Guristas"], 1, 2_000_000, null, 0.75)] }),
    ],
    sources: {
      grid: { available: true, kept: 812, retentionMs: 30 * 86_400_000, gapMs: 10 * MINUTE },
      offgrid: { available: true },
    },
  };
}

function reportPayload() {
  return {
    online: true, ok: true, available: true, serverTime: NOW,
    battle: {
      ...summary(),
      groups: [
        { key: "c1", name: "Red Corp", corporationID: 98000001, side: 0, shipsLost: 1, iskLost: 100_000_000,
          damageDone: 7000, damageTaken: 3000, finalBlows: 2, pilots: 2 },
        { key: "c3", name: "Green Corp", corporationID: 98000003, side: 0, shipsLost: 0, iskLost: 0,
          damageDone: 2000, damageTaken: 0, finalBlows: 0, pilots: 1 },
        { key: "c2", name: "Blue Corp", corporationID: 98000002, side: 1, shipsLost: 2, iskLost: 300_000_000,
          damageDone: 4000, damageTaken: 9000, finalBlows: 1, pilots: 2 },
      ],
      pilots: [
        { key: "p11", group: "c1", characterID: 11, actorID: "lu-11", name: "Ivan Tallis", shipTypeID: 24690,
          shipName: "Hurricane", lost: 0, iskLost: 0, damageTaken: 0, damageDone: 7000, kills: 2, finalBlows: 2 },
        { key: "p12", group: "c1", characterID: 12, actorID: null, name: "Mara Venn", shipTypeID: 587,
          shipName: "Rifter", lost: 1, iskLost: 100_000_000, damageTaken: 3000, damageDone: 0, kills: 0 },
        { key: "p31", group: "c3", characterID: 31, name: "Oda Lark", shipTypeID: 587, shipName: "Rifter",
          lost: 0, iskLost: 0, damageTaken: 0, damageDone: 2000, kills: 1 },
        { key: "p21", group: "c2", characterID: 21, name: "Tor Bey", shipTypeID: 24698, shipName: "Drake",
          lost: 1, iskLost: 200_000_000, damageTaken: 6000, damageDone: 4000, kills: 1 },
        { key: "p22", group: "c2", characterID: 22, name: "Sol Ash", shipTypeID: 621, shipName: "Caracal",
          lost: 1, iskLost: 100_000_000, damageTaken: 3000, damageDone: 0, kills: 0 },
      ],
    },
  };
}

async function bootPanel() {
  const asked = [];
  const { document, nodes, listeners } = createFakeDocument();
  const context = {
    console, Date, Math, JSON, URL, URLSearchParams,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 1, addEventListener() {}, location: { href: "http://127.0.0.1:8099/" } },
    location: { href: "http://127.0.0.1:8099/" },
    navigator: { userAgent: "node" },
    async fetch(url) {
      asked.push(String(url));
      const route = String(url).split("?", 1)[0];
      const body = route === "api/battles" ? battlesPayload()
        : route === "api/battle" ? reportPayload()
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
  const fire = async (nodeID, type, target) => {
    for (const handler of listeners.get(nodeID + ":" + type) || []) handler({ target });
    await settle(3);
  };
  return {
    app, asked, listeners, settle, fire,
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    // A click on a battle button inside the inspector. The fake nodes answer
    // `closest` with null, so the target carries its own answer.
    async inspectorClick(dataset) {
      await fire("insp", "click", {
        closest: (selector) => (selector === "[data-battle-move], [data-battle-reset]" ? { dataset } : null),
      });
    },
  };
}

const plain = (html) => String(html).replace(/(\d)[,\s  ](?=\d{3}\b)/g, "$1");

test("Conflict lists every battle with both sides, and asks only for the size it shows", async () => {
  const panel = await bootPanel();
  const table = panel.html("battletable");
  assert.match(table, /data-ent="system:30002659"[^>]*>Perold/);
  assert.ok(table.includes("Red Corp, Green Corp") && table.includes("Blue Corp"), table);
  assert.ok(table.includes("on grid") && table.includes("off grid"));
  assert.ok(table.includes("Border raid"), "an off-grid battle names its campaign");
  assert.match(table, /data-ent="battle:g101"/);
  assert.ok(table.includes('title="Hull base price'), "an off-grid value says it is the hull's");
  assert.ok(panel.asked.some((url) => url.startsWith("api/battles?") && url.includes("minLosses=2")),
    panel.asked.join(" "));
  assert.ok(plain(table).includes("812 killmails"), "the note says how much is kept");
});

test("the list filters by kind and text without asking again, and by size with a new read", async () => {
  const panel = await bootPanel();
  const before = panel.asked.filter((url) => url.startsWith("api/battles")).length;
  await panel.fire("ws-conflict", "change", { id: "battlekind", value: "offgrid", closest: () => null });
  let table = panel.html("battletable");
  assert.ok(table.includes("Perimeter") && !table.includes(">Perold<"), table);
  await panel.fire("ws-conflict", "change", { id: "battlekind", value: "all", closest: () => null });
  await panel.fire("ws-conflict", "input", { id: "battleq", value: "guristas", closest: () => null });
  table = panel.html("battletable");
  assert.ok(table.includes("Perimeter") && !table.includes(">Perold<"));
  assert.equal(panel.asked.filter((url) => url.startsWith("api/battles")).length, before);
  await panel.fire("ws-conflict", "change", { id: "battlemin", value: "10", closest: () => null });
  assert.ok(panel.asked.some((url) => url.includes("minLosses=10")));
});

test("a battle opens as a report: two sides, their totals and every pilot", async () => {
  const panel = await bootPanel();
  assert.equal(clickMention(panel.listeners, panel.html("battletable"), "battle"), "battle:g101");
  await panel.settle(6);
  assert.equal(panel.app.inspector.inspectorCurrent().type, "battle");
  const head = panel.html("insphead");
  assert.ok(head.includes("Perold"), head);
  const body = plain(panel.html("inspbody"));
  assert.ok(body.includes("Side A") && body.includes("Side B"), body);
  assert.ok(body.includes("75.0%") && body.includes("25.0%"), "efficiency per side");
  assert.match(body, /data-ent="pilot:lu-11"[^>]*>Ivan Tallis/, "a Living Universe pilot opens its fit");
  assert.ok(body.includes("Mara Venn") && body.includes('class="lost"'), "a lost ship's row is marked");
  assert.match(body, /data-ent="corp:98000002"/);
  assert.ok(!body.includes("Put the sides back"));
});

test("moving a group recomputes both sides on the page, and putting them back undoes it", async () => {
  const panel = await bootPanel();
  clickMention(panel.listeners, panel.html("battletable"), "battle");
  await panel.settle(6);
  const reads = panel.asked.filter((url) => url.startsWith("api/battle?")).length;
  await panel.inspectorClick({ battleMove: "c3" });
  const moved = plain(panel.html("inspbody"));
  assert.ok(moved.includes("Put the sides back"), moved);
  // Green did 2000 of Side A's 9000; on Side B it joins Blue's 4000.
  const sideB = moved.slice(moved.indexOf("<b>Side B</b>"));
  assert.ok(sideB.includes("Oda Lark") && sideB.includes("6000"), sideB.slice(0, 900));
  assert.equal(panel.asked.filter((url) => url.startsWith("api/battle?")).length, reads, "no request for a move");
  await panel.inspectorClick({ battleReset: "1" });
  const back = plain(panel.html("inspbody"));
  assert.ok(!back.includes("Put the sides back"));
  assert.ok(back.slice(back.indexOf("<b>Side A</b>"), back.indexOf("<b>Side B</b>")).includes("Oda Lark"));
});

test("an off-grid report says its values are hull prices and its damage unknown", async () => {
  const panel = await bootPanel();
  const battles = panel.app.battles;
  const markup = battles.battleReportMarkup({
    ...reportPayload().battle, battleID: "eLUC-7", kind: "offgrid", valueBasis: "hull", damageKnown: false,
    groups: [{ key: "n:A", name: "State Protectorate", side: 0, shipsLost: 1, iskLost: 1_000_000,
      damageDone: null, pilots: 1 }, { key: "n:B", name: "Guristas", side: 1, shipsLost: 0, iskLost: 0,
      damageDone: null, pilots: 0 }],
    pilots: [{ key: "l1", group: "n:A", actorID: "a1", name: "Ann", shipTypeID: 620, shipName: "Osprey",
      lost: 1, iskLost: 1_000_000, damageTaken: null, damageDone: null, kills: 0 }],
  }, "report");
  assert.ok(markup.includes("base price"), markup);
  assert.ok(markup.includes("unknown"), "damage is unknown, not zero");
});
