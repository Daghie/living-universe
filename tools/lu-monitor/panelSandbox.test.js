"use strict";
/**
 * The Sandbox slide-over, mounted as the browser runs it.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelSandbox.test.js
 *
 * The Sandbox was a tab; it is a slide-over now, opened from the header or from
 * an action that needs it, over whatever workspace is showing. Every button on
 * it changes the running world, and three of them cannot
 * be taken back: a system-wide NPC clear, a system-wide wreck clear, and a
 * staged fleet battle that lands a hundred hostile hulls beside you. What each
 * one posts is assembled from module state that a dozen other clicks mutate --
 * `fleetOrders`, `ratAmount`, `ratDelivery`, the two arming flags -- so the
 * cases here are about the request that leaves, not the markup that led to it.
 *
 * Three shapes are worth naming, because they are the ones a change would break
 * quietly:
 *
 *   1. The order of battle is read back OFF THE BOXES at press time, not off
 *      the state the input events built, because a value the browser restored
 *      on a reload never fired an input event.
 *   2. `fleetClassAllows` refuses a class/role pair the server has no doctrine
 *      for. A box the panel offered for one would be a button that always fails.
 *   3. A system-scoped clear arms on its first press and only posts on the
 *      second, and arming one clear must never arm the other.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createFakeDocument, mountModules } = require("./panelDom.js");

const OWNER = 90_000_001;

// The NPC catalog as /api/hiring reports it: what may be spawned, how it may
// arrive, and the cap each arrival mode carries.
const RATS = {
  available: true,
  amounts: [1, 5, 10, 25, 50],
  deliveries: [
    { deliveryID: "beside", name: "Beside me", maxAmount: 50, note: "They appear next to you." },
    { deliveryID: "warpin", name: "Warp in", maxAmount: 25, note: "They warp to you." },
  ],
  grades: [
    { gradeID: "standard", name: "Standard", note: "The authored pirate pools." },
    { gradeID: "elite", name: "Elite", note: "The heavier variants." },
  ],
  factions: [
    {
      name: "Guristas", damage: "kinetic/thermal",
      grades: {
        standard: { poolID: "guristas_standard", entryCount: 24 },
        elite: { poolID: "guristas_elite", entryCount: 9 },
      },
    },
    {
      name: "Blood Raiders", damage: "EM/thermal",
      // No elite pool, which is the case that must disable the button rather
      // than post an empty poolID.
      grades: { standard: { poolID: "blood_standard", entryCount: 18 } },
    },
  ],
};

function hiringPayload({ online = true, docked = false, rats = RATS } = {}) {
  return {
    online,
    available: true,
    nowMs: 1_700_000_000_000,
    pilots: [{
      characterID: OWNER,
      name: "Rin Kado",
      characterName: "Rin Kado",
      systemID: 30_000_142,
      systemName: "Jita",
      docked,
    }],
    packages: [],
    slots: { used: 0, max: 4 },
    rats,
  };
}

async function bootPanel(options = {}) {
  const { document, nodes, listeners } = createFakeDocument();
  const posts = [];
  const answer = options.answer
    || { online: true, success: true, message: "Done.", command: "/npc guristas_standard 5" };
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
        return { ok: true, status: 200, async json() { return answer; } };
      }
      const body = route === "api/hiring"
        ? hiringPayload(options)
        : route === "api/contracts"
          ? { available: false, nowMs: 1_700_000_000_000, dbPath: "-", namesLoaded: true, contracts: [], message: "No contracts." }
          : { available: false, message: "not under test" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);

  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const html = () => String(nodes.get("rats") ? nodes.get("rats").innerHTML : "");

  // The half of "rendering" the stub does not do: a browser that parses this
  // markup ends up with an input node per box, carrying the value the markup
  // wrote. The order-of-battle press reads those nodes back, so without this
  // every box would read as empty and the stage button would always refuse.
  // Called after each repaint, never before a handler, so a value a test sets by
  // hand is still there when the press reads it.
  const paint = () => {
    for (const [, id, value] of html().matchAll(/<input[^>]*id="([^"]+)"[^>]*value="([^"]*)"/g)) {
      document.getElementById(id).value = value;
    }
  };

  await settle();
  await settle();
  await settle();
  paint();

  return {
    app,
    posts,
    nodes,
    listeners,
    html,
    settle,
    // A click on a node the page bound a listener to by id.
    async press(id) {
      for (const handler of listeners.get(id + ":click") || []) handler({ target: { closest: () => null } });
      await settle();
    },
    async keydown(key) {
      for (const handler of listeners.get("document:keydown") || []) {
        handler({ key, target: { closest: () => null } });
      }
      await settle();
    },
    // A document-level click on a `data-sandbox` action, the way the one
    // delegated listener sees it.
    async action(dataset) {
      for (const handler of listeners.get("document:click") || []) {
        handler({ target: { closest: (selector) => (selector === "[data-sandbox]" ? { dataset } : null) },
          preventDefault() {} });
      }
      await settle();
    },
    async click(matches) {
      const handlers = listeners.get("rats:click") || [];
      assert.ok(handlers.length > 0, "the sandbox should have a click handler");
      for (const handler of handlers) {
        handler({ target: { closest: (selector) => matches[selector] || null } });
      }
      await settle();
      paint();
    },
    // An input event on one of the order-of-battle boxes, matched by id the way
    // the real handler matches it.
    type(id, value) {
      const node = document.getElementById(id);
      node.value = String(value);
      for (const handler of listeners.get("rats:input") || []) {
        handler({ target: { id, value: String(value) } });
      }
      return settle();
    },
  };
}

const spawn = (poolID) => ({ "button[data-rat-pool]": { disabled: false, dataset: { ratPool: poolID } } });
const chip = (kind, value) => ({
  "button[data-rat-amount], button[data-rat-delivery], button[data-rat-grade]":
    { disabled: false, dataset: { [kind]: value } },
});
const ratClear = (scope) => ({ "button[data-rat-clear]": { disabled: false, dataset: { ratClear: scope } } });
const wreckClear = (scope) => ({ "button[data-wreck-clear]": { disabled: false, dataset: { wreckClear: scope } } });
const stage = () => ({ "button[data-fleet-stage]": { disabled: false, dataset: {} } });

test("the sandbox draws the catalog the server reported, not one of its own", async () => {
  const panel = await bootPanel();
  const html = panel.html();

  assert.ok(html.includes("Spawn rats on my grid"));
  assert.ok(html.includes("Guristas") && html.includes("Blood Raiders"), "every faction is offered");
  assert.ok(html.includes("24 hulls"), "with the size of the pool behind it");
  assert.ok(html.includes("Beside me") && html.includes("Warp in"), "and both arrival modes");
  assert.ok(!html.includes("undefined"), "no field reached the operator as a literal undefined");
});

test("spawning posts the pool, the amount and the arrival mode that were chosen", async () => {
  const panel = await bootPanel();
  await panel.click(chip("ratAmount", "10"));
  await panel.click(spawn("guristas_standard"));

  assert.deepEqual(panel.posts, [{
    route: "api/rats",
    body: { characterID: OWNER, poolID: "guristas_standard", amount: 10, delivery: "beside" },
  }]);
  assert.ok(panel.html().includes("Done."), "and the server's answer is shown");
});

test("an arrival mode with a lower cap moves the amount down instead of over-asking", async () => {
  // "Beside me" takes 50, "Warp in" takes 25. Choosing 50 and then switching
  // must not post 50 at a command that refuses it.
  const panel = await bootPanel();
  await panel.click(chip("ratAmount", "50"));
  await panel.click(chip("ratDelivery", "warpin"));
  await panel.click(spawn("guristas_standard"));

  assert.equal(panel.posts[0].body.amount, 25, "the chosen amount snapped to the new cap");
  assert.equal(panel.posts[0].body.delivery, "warpin");
});

test("a faction with no pool at the chosen grade is refused rather than posted empty", async () => {
  const panel = await bootPanel();
  await panel.click(chip("ratGrade", "elite"));
  const html = panel.html();

  assert.ok(html.includes("No elite pool"), "the row says why it cannot be pressed");
  // The Blood Raiders button carries an empty pool and is disabled; the
  // Guristas one is not. Both are in the same markup, so the disabled attribute
  // is what tells them apart.
  assert.ok(/data-rat-pool=""[^>]*disabled/.test(html), "and the button is disabled");
  assert.ok(html.includes("guristas_elite"), "the faction that does have one is still offered");
});

test("a docked pilot is told to undock rather than offered a spawn that fails", async () => {
  const panel = await bootPanel({ docked: true });
  assert.ok(panel.html().includes("Undock to spawn"));
});

test("an unreachable bridge replaces the whole slide-over with the reason", async () => {
  const panel = await bootPanel({ online: false });
  const html = panel.html();
  assert.ok(html.includes("Sandbox"), "the heading stays");
  assert.ok(!html.includes("data-rat-pool"), "but nothing is pressable");
});

test("a server with no spawn pools says so instead of drawing an empty grid", async () => {
  const panel = await bootPanel({ rats: { available: false, reason: "NPC spawning is switched off." } });
  assert.ok(panel.html().includes("NPC spawning is switched off."));
});

test("clearing the grid posts at once; clearing the system arms first", async () => {
  const panel = await bootPanel();

  await panel.click(ratClear("grid"));
  assert.deepEqual(panel.posts, [{ route: "api/ratclear", body: { characterID: OWNER, scope: "grid" } }],
    "the grid clear is reversible enough to go straight through");

  await panel.click(ratClear("system"));
  assert.equal(panel.posts.length, 1, "the system clear must not fire on its first press");
  await panel.click(ratClear("system"));
  assert.deepEqual(panel.posts[1], { route: "api/ratclear", body: { characterID: OWNER, scope: "system" } });
});

test("arming the NPC clear does not arm the wreck clear beside it", async () => {
  const panel = await bootPanel();
  await panel.click(ratClear("system"));
  // If the two shared one flag, this press would post rather than arm.
  await panel.click(wreckClear("system"));
  assert.equal(panel.posts.length, 0, "neither clear has fired");

  await panel.click(wreckClear("system"));
  assert.deepEqual(panel.posts, [{ route: "api/wreckclear", body: { characterID: OWNER, scope: "system" } }]);
});

test("the staged fleet battle posts both sides and the separation in metres", async () => {
  const panel = await bootPanel();
  await panel.click(stage());

  assert.equal(panel.posts.length, 1);
  const { route, body } = panel.posts[0];
  assert.equal(route, "api/mixedduel");
  assert.equal(body.characterID, OWNER);
  // The shipped order of battle: three snipers, two brawlers, two logi and two
  // tackle a side, ten kilometres apart.
  assert.equal(body.separationMeters, 10_000, "kilometres on the box, metres on the wire");
  assert.equal(body.sides.length, 2);
  assert.deepEqual(body.sides[0].battleship, { sniper: 3, brawler: 2 });
  assert.deepEqual(body.sides[0].frigate, { tackle: 2 });
  assert.equal(body.sides[0].cruiser.logi, 2);
});

test("the order of battle is read off the boxes, not off the last input event", async () => {
  // A value the browser restored on a reload never fired an input event, so a
  // stage that trusted module state would send the wrong fleet.
  const panel = await bootPanel();
  panel.nodes.get("fleet-0-battleship-sniper").value = "12";
  panel.nodes.get("fleet-1-frigate-tackle").value = "7";
  await panel.click(stage());

  assert.equal(panel.posts[0].body.sides[0].battleship.sniper, 12);
  assert.equal(panel.posts[0].body.sides[1].frigate.tackle, 7);
});

test("a box is capped at the hulls the spawner allows a side", async () => {
  const panel = await bootPanel();
  // The rest of Amarr is emptied, because 120 in one box plus the shipped six
  // in the others is over the side cap and would be refused rather than sent --
  // which is the case below this one.
  for (const box of [
    "fleet-0-battleship-brawler", "fleet-0-cruiser-sniper",
    "fleet-0-cruiser-brawler", "fleet-0-cruiser-logi", "fleet-0-frigate-tackle",
  ]) {
    panel.nodes.get(box).value = "0";
  }
  panel.nodes.get("fleet-0-battleship-sniper").value = "5000";
  await panel.click(stage());

  assert.equal(panel.posts[0].body.sides[0].battleship.sniper, 120,
    "the panel does not ask for what allianceFcFleet.js would refuse");
});

test("a side over the cap is refused here rather than clipped silently", async () => {
  const panel = await bootPanel();
  await panel.type("fleet-0-battleship-sniper", 120);
  await panel.click(stage());

  assert.equal(panel.posts.length, 0, "nothing was sent");
  assert.ok(panel.html().includes("A side is capped at 120 hulls"),
    "and the total, not just the box, is what it names");
});

test("an empty side is refused here rather than staged and rejected there", async () => {
  const panel = await bootPanel();
  for (const box of [
    "fleet-1-battleship-sniper", "fleet-1-battleship-brawler",
    "fleet-1-cruiser-sniper", "fleet-1-cruiser-brawler", "fleet-1-cruiser-logi",
    "fleet-1-frigate-tackle",
  ]) {
    panel.nodes.get(box).value = "0";
  }
  await panel.click(stage());

  assert.equal(panel.posts.length, 0, "nothing was sent");
  assert.ok(panel.html().includes("Caldari has no hulls in it"), "and the reason is on screen");
});

test("a class and role the server has no doctrine for is never typed into", async () => {
  // Cruisers have no tackle fit and frigates have no logi fit, so neither box
  // exists. Reaching the handler with one means a hand-edited DOM, and it must
  // not seed a key the spawner would reject.
  const panel = await bootPanel();
  await panel.type("fleet-0-cruiser-tackle", 40);
  await panel.click(stage());

  const side = panel.posts[0].body.sides[0];
  assert.equal(side.cruiser.tackle, undefined, "the refused pair never reached the order of battle");
  assert.ok(!panel.html().includes("fleet-0-cruiser-tackle"), "and no box was drawn for it");
});

test("the separation box keeps its last good distance rather than reverting", async () => {
  const panel = await bootPanel();
  await panel.type("fleetgap", 45);
  await panel.click(stage());
  assert.equal(panel.posts[0].body.separationMeters, 45_000);
});

// ---- the slide-over ----------------------------------------------------------

test("the header button opens the slide-over over the open workspace, and Close shuts it", async () => {
  const panel = await bootPanel();
  assert.equal(panel.app.sandbox.sandboxOpen, false, "closed until asked for");
  const before = panel.app.shell.tab;
  await panel.press("sandopen");
  assert.equal(panel.app.sandbox.sandboxOpen, true);
  assert.equal(panel.nodes.get("sandbox").hidden, false);
  assert.equal(panel.app.shell.tab, before, "the workspace under it does not change");
  assert.ok(panel.html().includes("data-rat-pool"), "the tools are drawn");
  await panel.press("sandclose");
  assert.equal(panel.app.sandbox.sandboxOpen, false);
  assert.equal(panel.nodes.get("sandbox").hidden, true);
});

test("Escape closes the slide-over, and an old link to the Sandbox tab opens it", async () => {
  const panel = await bootPanel();
  const before = panel.app.shell.tab;
  assert.equal(panel.app.shell.selectTab("sandbox"), true);
  assert.equal(panel.app.sandbox.sandboxOpen, true, "the old tab's name opens the slide-over");
  assert.equal(panel.app.shell.tab, before, "and is not a workspace");
  await panel.keydown("Escape");
  assert.equal(panel.app.sandbox.sandboxOpen, false);
});

test("opened from the header, the target is the acting character's grid", async () => {
  const panel = await bootPanel();
  await panel.press("sandopen");
  const target = String(panel.nodes.get("sandtarget").innerHTML);
  assert.ok(target.includes("Target: <b>Rin Kado</b>'s grid in <b>Jita</b>"), target);
});

test("opened from a system the character is in, the target is pre-filled with it", async () => {
  const panel = await bootPanel();
  await panel.action({ sandbox: "rats", sandboxSystem: "30000142", sandboxPlace: "Jita" });
  assert.equal(panel.app.sandbox.sandboxOpen, true);
  const target = String(panel.nodes.get("sandtarget").innerHTML);
  assert.ok(target.includes("Target: <b>Rin Kado</b>'s grid in <b>Jita</b>"), target);
});

test("opened from a system the character is not in, it says nothing here can act there", async () => {
  const panel = await bootPanel();
  await panel.action({ sandbox: "battle", sandboxSystem: "30002659", sandboxPlace: "Perold" });
  const target = String(panel.nodes.get("sandtarget").innerHTML);
  assert.ok(target.includes("Opened from <b>Perold</b>") && target.includes("nothing here can act there"), target);
  assert.ok(target.includes("Teleport from the inspector first"), "and how to make it act there");
  assert.ok(!target.startsWith('<div class="icallout warnc">Target:'), "Perold is not offered as the target");
});
