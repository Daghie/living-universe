"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

test("Fit Finder reads an EFT fit: hull, counts, offline and empty slots", async () => {
  const { parseFit } = await import("./app/playerTools.js");
  assert.deepEqual(parseFit("[Rifter, x]\n\nGun /OFFLINE\nGun\n[Empty Low slot]\nDrone x5"),
    [{ name: "Rifter", qty: 1, hull: true }, { name: "Gun", qty: 2, hull: false }, { name: "Drone", qty: 5, hull: false }]);
});

test("Fit Finder and Pricer screens say what is missing and escape names", async () => {
  const { fitHtml, sellHtml } = await import("./app/playerTools.js");
  assert.match(fitHtml({ unresolved: ["<b>"], items: [] }), /&lt;b&gt;/);
  assert.match(sellHtml({ online: false, reason: "off" }), /off/);
  assert.match(sellHtml({ items: [], noBuyers: [{ typeId: 34, name: "Tritanium", qty: 5 }], unsellable: [], oneStation: { stations: [] } }), /No buyers/);
});

test("the Fit Finder and Pricer calculations load inside the Monitor", () => {
  let tools;
  try { tools = require("./marketTools.js"); } catch (error) { assert.match(error.message, /market\.sqlite/); return; }
  assert.deepEqual(Object.keys(tools), ["fit", "sell", "route", "luMadeStock", "unmarkLuMade"]);
});

test("Inventory Pricer: Show route opens a pop-up, and the x, a click outside or Escape closes it", async () => {
  const { mountTools } = await import("./app/playerTools.js");
  const handlers = new Map();
  const node = (id) => ({ id, hidden: true, innerHTML: "", textContent: "", focus() {}, dataset: {},
    addEventListener(type, fn) { handlers.set(id + ":" + type, fn); } });
  const nodes = new Map(["mpane-fit", "mpane-pricer", "tlsellout", "troute", "trouteTitle", "trouteBody", "trouteClose"].map((id) => [id, node(id)]));
  const stop = { stationId: 60003760, systemId: 30000142, stationName: "Jita IV - Moon 4", security: 0.9, proceeds: 100, items: [{ name: "Tritanium", units: 5 }] };
  const sale = { stationName: "Jita IV - Moon 4", security: 0.9, jumps: 0, proceeds: 100, units: 5, complete: true };
  const answers = {
    sell: { items: [{ typeId: 34, name: "Tritanium", qty: 5, highest: sale, closest: null, optimal: null }], noBuyers: [], unsellable: [],
      highestPlan: { total: 100, cut: 0, stops: [stop] }, oneStation: { optimal: null, highest: null, stations: [] }, caps: {} },
    route: { from: { systemId: 30000142, name: "Jita", stationIds: [] }, exact: true, totalJumps: 0, unreachable: [],
      legs: [{ systemId: 30000142, systemName: "Jita", jumps: 0, cumulative: 0, stationIds: [60003760] }] },
  };
  globalThis.fetch = async (url) => ({ json: async () => answers[/tools\/(\w+)/.exec(url)[1]] });
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  const tools = mountTools({ doc: { getElementById: (id) => nodes.get(id) || null }, regions: () => [] });
  tools.open("pricer");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(nodes.get("tlsellout").innerHTML, /data-troute/);
  const click = (target) => handlers.get(target.id + ":click")({ target });
  const route = { closest: (selector) => (selector === "[data-troute]" ? route : null) };
  handlers.get("mpane-pricer:click")({ target: route });
  assert.equal(nodes.get("troute").hidden, false, "the pop-up opens at once");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(nodes.get("trouteTitle").textContent, /Route/);
  assert.match(nodes.get("trouteBody").innerHTML, /Jita/);
  const x = { closest: (selector) => (selector === "#trouteClose" ? x : null) };
  handlers.get("troute:click")({ target: x });
  assert.equal(nodes.get("troute").hidden, true, "the x closes it");
  handlers.get("mpane-pricer:click")({ target: route });
  handlers.get("troute:click")({ target: nodes.get("troute") });
  assert.equal(nodes.get("troute").hidden, true, "a click outside closes it");
  handlers.get("mpane-pricer:click")({ target: route });
  handlers.get("troute:keydown")({ key: "Escape" });
  assert.equal(nodes.get("troute").hidden, true, "Escape closes it");
});
