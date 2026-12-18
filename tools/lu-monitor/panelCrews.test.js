"use strict";
/**
 * The Crews tab, mounted as the browser runs it.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelCrews.test.js
 *
 * This is the tab the panel opens on, and the one that SENDS: every button on a
 * card posts to api/order or api/dismiss, and what it posts is assembled from
 * `data-` attributes the same file wrote into the markup a moment earlier. A
 * renamed field there is not a blank cell, it is an order aimed at the wrong
 * contract -- or, for Dismiss, a crew destroyed with no undo.
 *
 * So the cases here are mostly about the wire: what gets posted, when nothing
 * gets posted, and what the operator is shown when the server refuses. The
 * payloads are built by reader.js's own normalizeContract() rather than written
 * out by hand, so a change to the projection reaches this file as a failure
 * instead of leaving it asserting about a shape the panel no longer receives.
 */

const test = require("node:test");
const assert = require("node:assert");

const { clickMention, createFakeDocument, mountModules } = require("./panelDom.js");
const reader = require("./reader.js");
const { NameBook } = require("./names.js");

const NOW_MS = 1_700_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const OWNER = 90_000_001;

// An empty name book resolves every ID to "System 30000142"-style text, which is
// what a panel with no names.json shows and is enough to assert against.
const BOOK = new NameBook({});

// A stored contract record, in the shape services/industrialHirelings writes.
// Only the fields the reader looks at are here; anything absent exercises the
// reader's own "the record predates this field" branches, which is the state a
// real world upgraded in place is in.
function record(overrides = {}) {
  return {
    serial: 7,
    schemaVersion: 2,
    crewName: "Deep Core Six",
    tier: 2,
    tierLabel: "Journeyman",
    composition: "3 miners, 1 hauler, 2 escorts",
    role: "miner",
    state: "active",
    order: "support_mining",
    threatState: "clear",
    ownerCharacterID: OWNER,
    ownerCorporationID: 1_000_035,
    currentSystemID: 30_000_142,
    assignedSystemID: 30_000_142,
    homeStationID: 60_003_760,
    createdAtMs: NOW_MS - (3 * HOUR_MS),
    updatedAtMs: NOW_MS,
    expiresAtMs: NOW_MS + (6 * HOUR_MS),
    activePayrollISKPerHour: 4_500_000,
    mobilizationFeeISK: 12_000_000,
    refundableLossEscrowISK: 30_000_000,
    cargoStatus: "hauling",
    cargoState: {
      minerHolds: { "1": { volumeM3: 4_200 } },
      sealedCans: [{ volumeM3: 8_000 }],
      haulerLoads: { "1": { volumeM3: 15_000 } },
    },
    miningSupport: { burstsConfigured: 1, burstsActive: 1, updatedAtMs: NOW_MS },
    members: [
      { slotID: 1, role: "miner", shipTypeName: "Covetor", state: "deployed", isCrewChief: true },
      { slotID: 2, role: "miner", shipTypeName: "Covetor", state: "unmaterialized" },
      { slotID: 3, role: "escort", shipTypeName: "Vexor", state: "lost" },
    ],
    statistics: { oreMinedM3: 120_000, cargoHauledM3: 96_000, tripsCompleted: 4 },
    ...overrides,
  };
}

function contractsPayload(records) {
  const contracts = records.map((stored, index) =>
    reader.normalizeContract("crew-contract-" + (index + 1), stored, NOW_MS, BOOK));
  return {
    available: true,
    nowMs: NOW_MS,
    dbPath: "fixture-gamestore.sqlite",
    namesLoaded: true,
    errors: [],
    contracts,
    totals: reader.summarize(contracts),
  };
}

// The hiring context. `online` is what decides whether an order button is
// pressable at all, so it is a knob rather than a constant.
function hiringPayload({ online = true } = {}) {
  return {
    online,
    available: true,
    nowMs: NOW_MS,
    pilots: [{ characterID: OWNER, characterName: "Rin Kado", systemID: 30_000_142, systemName: "Jita" }],
    packages: [],
    slots: { used: 1, max: 4 },
  };
}

async function bootPanel({ records = [record()], online = true, answer = null } = {}) {
  const { document, nodes, listeners } = createFakeDocument();
  const posts = [];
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
    async fetch(url, init) {
      const route = String(url).split("?", 1)[0];
      if (init && init.method === "POST") {
        posts.push({ route, body: JSON.parse(init.body) });
        // The bridge's own answer shape: `online` says whether the server was
        // reached at all, `success` whether it agreed to do it.
        return {
          ok: true,
          status: 200,
          async json() {
            return answer || { online: true, success: true, message: "Ordered.", command: "/hireling order" };
          },
        };
      }
      const body = route === "api/contracts"
        ? contractsPayload(records)
        : route === "api/hiring"
          ? hiringPayload({ online })
          : { available: false, message: "not under test" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);

  const settle = () => new Promise((resolve) => setImmediate(resolve));
  // main.js boots the page, which polls contracts and hiring. Both have to land
  // before a card exists to click.
  await settle();
  await settle();
  await settle();

  return {
    app,
    posts,
    listeners,
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    text: (id) => String(nodes.get(id) ? nodes.get(id).textContent : ""),
    settle,
    // A click on #cards, matched the way the real delegated handler matches it:
    // by asking event.target.closest() for a selector.
    click(matches) {
      const handlers = listeners.get("cards:click") || [];
      assert.ok(handlers.length > 0, "the cards container should have a click handler");
      for (const handler of handlers) {
        handler({ target: { closest: (selector) => matches[selector] || null } });
      }
      return settle();
    },
  };
}

// The two shapes event.target.closest() answers with, as the markup writes them.
const orderButton = (verb, serial = 7, owner = OWNER) => ({
  "button[data-order]": { disabled: false, dataset: { order: verb, serial: String(serial), owner: String(owner) } },
});
const dismissButton = (serial = 7, owner = OWNER) => ({
  "button[data-dismiss]": { disabled: false, dataset: { dismiss: String(serial), owner: String(owner) } },
});
const cancelButton = () => ({ "button[data-dismiss-cancel]": { disabled: false, dataset: {} } });

test("a crew card names the crew, its hulls and where they are", async () => {
  const panel = await bootPanel();
  const cards = panel.html("cards");

  assert.ok(cards.includes("Deep Core Six"), "the card is titled with the crew's name");
  assert.ok(cards.includes("Tier Journeyman"), "and says which tier it is");
  assert.ok(cards.includes("2 of 3 hulls"), "the roster counts the living hulls");
  assert.ok(cards.includes("(1 lost)"), "and says how many are gone");
  assert.ok(cards.includes("Covetor") && cards.includes("Vexor"), "every hull is named");
  assert.ok(cards.includes("System 30000142"), "the position is drawn");
  assert.ok(cards.includes("Boosting (1/1)"), "and the burst state the scheduler reported");
  assert.ok(!cards.includes("undefined"), "no field reached the operator as a literal undefined");
  assert.ok(!cards.includes("NaN"), "and no number did either");
});

test("a crew's name opens the crew in the inspector, and its system is a link too", async () => {
  const panel = await bootPanel();
  const cards = panel.html("cards");
  assert.match(cards, /data-ent="system:30000142"/, "the position opens its system");

  const ref = clickMention(panel.listeners, cards, "crew");
  assert.equal(ref, "crew:crew-contract-1");
  for (let i = 0; i < 4; i += 1) await panel.settle();
  assert.deepEqual(panel.app.inspector.inspectorCurrent(), { type: "crew", id: "crew-contract-1", tab: "" });
  assert.ok(panel.html("insphead").includes("Deep Core Six"), panel.html("insphead"));
  assert.ok(panel.html("inspbody").includes("2 of 3"), "the inspector counts the living hulls");
});

test("the totals row adds up the fleet rather than one card", async () => {
  const panel = await bootPanel({ records: [record(), record({ serial: 9, state: "archived" })] });
  const totals = panel.html("totals");

  assert.ok(totals.includes("Crews on contract"), "the tile is labelled");
  assert.ok(totals.includes("1 working"), "an archived contract is not on contract");
  assert.ok(panel.text("crewshead .count").includes("1 on contract"),
    "and the heading says the same thing the tiles do");
  assert.ok(panel.text("crewshead .count").includes("1 archived"));
});

test("an order posts the verb, the serial and the owner it was drawn with", async () => {
  const panel = await bootPanel();
  await panel.click(orderButton("home"));

  assert.equal(panel.posts.length, 1, "one button press is one request");
  assert.deepEqual(panel.posts[0], {
    route: "api/order",
    // The serial goes over as "#7" because that is what /hireling parses. A
    // change here is an order aimed at a contract nobody asked about.
    body: { characterID: OWNER, contract: "#7", order: "home" },
  });
  assert.ok(panel.html("cards").includes("Ordered."), "and the server's answer is shown");
});

test("a refusal is shown in the server's own words, not the panel's", async () => {
  const panel = await bootPanel({
    answer: { online: true, success: false, message: "That crew is already docked.", command: "/hireling order #7 home" },
  });
  await panel.click(orderButton("home"));

  const cards = panel.html("cards");
  assert.ok(cards.includes("That crew is already docked."), "the refusal is verbatim");
  assert.ok(cards.includes("/hireling order #7 home"), "with the command it stood for");
});

test("an unreachable bridge disables the buttons and says why", async () => {
  const panel = await bootPanel({ online: false });
  const cards = panel.html("cards");

  assert.ok(cards.includes("Orders need the server; the bridge is not reachable."));
  assert.ok(/data-order="home"[^>]*disabled/.test(cards), "and every order button is disabled");
});

test("dismiss is armed by its first click and posts only on the second", async () => {
  const panel = await bootPanel();

  await panel.click(dismissButton());
  assert.equal(panel.posts.length, 0, "the first press must not destroy anything");
  const armed = panel.html("cards");
  assert.ok(armed.includes("Confirm dismiss"), "it unfolds into a confirmation");
  assert.ok(armed.includes("Destroys 3 hulls"), "which counts what would be destroyed");
  assert.ok(armed.includes("cannot be undone"), "and says the part that matters");

  await panel.click(dismissButton());
  assert.deepEqual(panel.posts, [{ route: "api/dismiss", body: { characterID: OWNER, contract: "#7" } }]);
});

test("cancelling a dismissal disarms it, and so does giving an order instead", async () => {
  const panel = await bootPanel();

  await panel.click(dismissButton());
  await panel.click(cancelButton());
  assert.ok(!panel.html("cards").includes("Confirm dismiss"), "Cancel folds it back up");
  assert.equal(panel.posts.length, 0);

  // Changing your mind by ordering the crew about must not leave the confirm
  // button sitting there armed for the next click.
  await panel.click(dismissButton());
  await panel.click(orderButton("standby"));
  assert.ok(!panel.html("cards").includes("Confirm dismiss"), "an order disarms it too");
  assert.equal(panel.posts.length, 1, "and only the order was sent");
  assert.equal(panel.posts[0].route, "api/order");
});

test("a legacy single-pilot contract says so instead of drawing an empty roster", async () => {
  const panel = await bootPanel({
    records: [record({ schemaVersion: 1, crewName: null, members: undefined, miningSupport: undefined })],
  });
  const cards = panel.html("cards");

  assert.ok(cards.includes("carries no roster"), "the absence is named");
  assert.ok(cards.includes("Legacy miner contract"), "and the card says which kind it is");
  assert.ok(cards.includes("Miner #0007"), "and it falls back to role and serial for a title");
  assert.ok(!cards.includes("undefined"));
});

test("orders that bind to the owner's ship name the owner and the system they are in", async () => {
  const panel = await bootPanel();
  const cards = panel.html("cards");
  assert.ok(cards.includes("Mine and Haul") === false, "a miner has no haul verb");
  assert.match(cards, /Mine binds to the ship <b>Rin Kado<\/b> is flying right now, in <span class="ent" data-ent="system:30000142"/,
    cards);
});

test("On Atlas opens the crew and centres the Atlas on where it is", async () => {
  const panel = await bootPanel();
  const cards = panel.html("cards");
  assert.match(cards, /data-onatlas="crew-contract-1" data-system="30000142">On Atlas/, cards);

  await panel.click({ "button[data-onatlas]": { dataset: { onatlas: "crew-contract-1", system: "30000142" } } });
  assert.equal(panel.app.shell.tab, "atlas", "the Atlas opens");
  assert.deepEqual({ ...panel.app.inspector.inspectorCurrent() }, { type: "crew", id: "crew-contract-1", tab: "" });
  assert.equal(panel.posts.length, 0, "and nothing is posted: it reads");
});

test("the source line says the cards are the game store's and the orders are the bridge's", async () => {
  const panel = await bootPanel();
  const source = panel.html("crewssrc");
  assert.match(source, /srcpill snap">snapshot<\/span> contracts from the game store, read/, source);
  assert.ok(source.includes("newest contract written"), source);
  assert.match(source, /srcpill live">live<\/span> orders and hiring/, source);

  const offline = await bootPanel({ online: false });
  assert.match(offline.html("crewssrc"), /srcpill down">down<\/span> orders and hiring: the bridge is not reachable/);
});

test("nothing to show is a sentence, not an empty page", async () => {
  const panel = await bootPanel({ records: [] });
  assert.ok(panel.html("message").includes("Nothing to show."));
  assert.equal(panel.html("cards"), "", "and no card is left over from a previous read");
});
