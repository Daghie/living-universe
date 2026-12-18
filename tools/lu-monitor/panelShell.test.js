"use strict";
/**
 * The workspace switch, mounted as the browser runs it.
 *
 *   npm --prefix server run test:panel
 *   node --experimental-vm-modules --test tools/lu-monitor/panelShell.test.js
 *
 * Six workspaces: Atlas, Population, Economy, Conflict, My crews and Server.
 * The eleven tabs they replaced are gone from the page; their names still
 * arrive from old links, and each lands where its content went. Only the open
 * workspace polls.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { createFakeDocument, createFakeLocation, mountModules } = require("./panelDom.js");

// b23 C1 added Market, the order book, beside Economy.
const WORKSPACES = ["atlas", "population", "economy", "market", "conflict", "crews", "server"];

async function bootShell() {
  const { document, nodes, listeners } = createFakeDocument();
  const location = createFakeLocation("");
  const requests = [];
  const intervals = [];
  const context = {
    console, Date, Math, JSON, URL, URLSearchParams,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: (fn) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 1, addEventListener() {}, location },
    location,
    navigator: { userAgent: "node" },
    async fetch(url) {
      requests.push(String(url));
      const route = String(url).split("?", 1)[0];
      const body = route === "api/alliance"
        ? { online: true, running: false, reason: "Alliance war is off." }
        : route === "api/hiring" ? { online: true, pilots: [] }
          : route === "api/industry" ? { online: true, running: false, source: "none", reason: "off" }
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
  return {
    app,
    nodes,
    listeners,
    requests,
    settle,
    hidden: (id) => Boolean(nodes.get(id) && nodes.get(id).hidden),
    // boot() registers the open view's poll first; that is the one the clock runs.
    tick: async () => { intervals[0](); await settle(); },
    click: async (dataset) => {
      for (const handler of listeners.get("tabs:click") || []) {
        handler({ target: { closest: () => ({ dataset }) } });
      }
      await settle();
    },
  };
}

test("the switch lists the seven workspaces, and nothing else", () => {
  const html = fs.readFileSync(path.join(__dirname, "panel.html"), "utf8");
  const nav = html.slice(html.indexOf('<nav class="tabs"'), html.indexOf("</nav>"));
  const workspaces = [...nav.matchAll(/data-ws="([a-z]+)"/g)].map((match) => match[1]);
  assert.deepEqual(workspaces, WORKSPACES);
  assert.ok(!nav.includes("data-tab="), "no old tab is left on the switch");
  assert.ok(!nav.includes("Old tabs"));
  assert.match(html, /id="sandopen"[^>]*>Sandbox</, "the Sandbox opens from the header instead");
});

test("the old tabs' sections are gone from the page", () => {
  const html = fs.readFileSync(path.join(__dirname, "panel.html"), "utf8");
  for (const old of ["local", "fitting", "universe", "territory", "alliances", "industry", "sandbox", "pilots", "crews", "map", "author"]) {
    assert.ok(!html.includes('id="tab-' + old + '"'), "tab-" + old + " is still in panel.html");
  }
  for (const ws of WORKSPACES) assert.ok(html.includes('id="ws-' + ws + '"'), "ws-" + ws + " is missing");
  assert.ok(html.includes('id="sandbox"'), "and the Sandbox is a slide-over of its own");
});

test("a boot with no link opens the Atlas, and still reads the crews once for My crews", async () => {
  const panel = await bootShell();
  assert.equal(panel.app.shell.tab, "atlas");
  assert.equal(panel.hidden("ws-atlas"), false, "the Atlas shows");
  assert.equal(panel.hidden("ws-crews"), true, "and My crews waits to be opened");
  assert.ok(panel.requests.includes("api/contracts"), "the contracts are read once at boot");
  assert.equal(panel.app.shell.hashWorkspace(), "", "a link made on the Atlas carries no ?ws=");
  const html = fs.readFileSync(path.join(__dirname, "panel.html"), "utf8");
  assert.match(html, /<section id="ws-atlas">/, "the page is drawn on the Atlas before the first script runs");
  assert.match(html, /data-ws="atlas" aria-selected="true"/);
});

test("the shell knows the seven workspaces and no planned slot", async () => {
  const panel = await bootShell();
  assert.deepEqual(panel.app.shell.WORKSPACES.map((entry) => entry.id), WORKSPACES);
  assert.ok(!panel.app.shell.WORKSPACES.some((entry) => entry.planned));
});

test("every workspace opens its own section and hides the rest", async () => {
  const panel = await bootShell();
  for (const view of WORKSPACES) {
    assert.equal(panel.app.shell.selectTab(view), true, view);
    assert.equal(panel.hidden("ws-" + view), false, view + " shows");
    for (const other of WORKSPACES.filter((name) => name !== view)) {
      assert.equal(panel.hidden("ws-" + other), true, other + " hides under " + view);
    }
  }
});

test("each old tab's name lands on the workspace its content moved to", async () => {
  const panel = await bootShell();
  const moved = {
    pilots: "population", fitting: "population", local: "atlas", map: "atlas", author: "atlas",
    industry: "economy", territory: "conflict", alliances: "conflict", universe: "server",
  };
  for (const [old, workspace] of Object.entries(moved)) {
    panel.app.shell.selectTab("crews");
    assert.equal(panel.app.shell.selectTab(old), true, old);
    assert.equal(panel.app.shell.tab, workspace, old + " lands on " + workspace);
  }
  assert.equal(panel.app.shell.selectTab("nowhere"), false, "a name that is nothing changes nothing");
});

test("a workspace polls while it is open, and stops when it is left", async () => {
  const panel = await bootShell();
  await panel.click({ ws: "conflict" });
  assert.equal(panel.app.shell.tab, "conflict");
  assert.ok(panel.requests.includes("api/conflicts"), "arriving reads it");

  let start = panel.requests.length;
  await panel.tick();
  const polled = panel.requests.slice(start);
  for (const route of ["api/conflicts", "api/territory", "api/alliance", "api/losses"]) {
    assert.ok(polled.includes(route), "the clock polls " + route + ": " + polled.join(", "));
  }

  await panel.click({ ws: "server" });
  start = panel.requests.length;
  await panel.tick();
  const asked = panel.requests.slice(start);
  assert.ok(!asked.includes("api/conflicts"), "Conflict stops when it is left: " + asked.join(", "));
  assert.ok(asked.includes("api/universe"), "and the open workspace polls instead");
  assert.ok(!asked.some((url) => url.startsWith("api/industry")), "Economy is not polled from Server");
});
