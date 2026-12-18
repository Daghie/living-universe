"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFakeDocument, mountModules } = require("./panelDom");
const { Bridge } = require("./bridge");
const NOW = 1_770_000_000_000;

function payload() {
  return { online: true, available: true, serverTime: NOW, calls: [{
    id: "call-1", callerName: "Guristas miners", firstVictim: "worker", attackerName: "Owner Pilot",
    factionID: 500010, factionName: "Guristas Pirates", status: "live", openedAtMs: NOW - 30_000,
    attackSystem: { systemID: 3, systemName: "Target" }, victims: [],
    wings: [{ flightID: "wing-1", label: "Responder wing", reason: "attacked", status: "travelling",
      current: { systemID: 1, systemName: "Start" }, destination: { systemID: 3, systemName: "Target" },
      jumpsRemaining: 2, etaMs: 90_000, failReasonText: "" }],
  }], sightings: [], hunts: [] };
}

async function boot(answer = payload()) {
  const { document, nodes, listeners } = createFakeDocument();
  let now = NOW;
  const requested = [];
  const state = { answer };
  const context = { console, Math, JSON, URL, URLSearchParams, document,
    Date: class extends Date { static now() { return now; } },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0,
    async fetch(url) {
      requested.push(String(url));
      const calls = String(url).startsWith("api/calls");
      return { ok: true, status: 200, json: async () => calls ? state.answer
        : { available: true, serverTime: NOW, hunts: [], areas: [] } };
    },
  };
  const app = await mountModules("hunts.js", context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function fire(type, target) {
    for (const fn of listeners.get("terrbar:" + type) || []) fn({ target });
    await settle();
  }
  const view = key => fire("click", { closest: selector => selector === "button[data-terrview]"
    ? { dataset: { terrview: key } } : null });
  return { app, nodes, state, requested, view, fire, advance: ms => { now += ms; },
    html: () => ["terrbar", "terrbody", "terrmessage"].map(id => nodes.get(id)?.innerHTML || "").join(" ") };
}

test("Conflict > Help calls shows caller, reason, current/destination, jumps, ETA and state", async () => {
  const p = await boot();
  await p.app.hunts.pollHunts();
  assert.match(p.html(), /Help calls/);
  assert.equal(p.requested.some(url => url.startsWith("api/calls")), false, "no background help-call read");
  await p.view("calls");
  const html = p.html();
  for (const text of ["Guristas miners", "Owner Pilot", "Responder wing", "attacked", "Start", "Target", "travelling"])
    assert.ok(html.includes(text), text);
  assert.match(html, /2/);
  assert.match(html, /1m 30s/);
  assert.equal(p.requested.filter(url => url === "api/calls").length, 1);
});

test("Help calls reads only while open, no faster than 10s; refresh and all switch read on demand", async () => {
  const p = await boot();
  await p.app.hunts.pollHunts();
  await p.view("calls");
  const count = () => p.requested.filter(url => url.startsWith("api/calls")).length;
  await p.app.hunts.pollHunts();
  p.advance(9_999);
  await p.app.hunts.pollHunts();
  assert.equal(count(), 1);
  p.advance(1);
  await p.app.hunts.pollHunts();
  assert.equal(count(), 2);
  await p.fire("click", { closest: selector => selector === "button[data-calls-refresh]" ? {} : null });
  assert.equal(count(), 3);
  await p.fire("change", { id: "callsall", checked: true });
  assert.equal(p.requested.at(-1), "api/calls?all=1");
  await p.view("hunts");
  p.advance(20_000);
  await p.app.hunts.pollHunts();
  assert.equal(count(), 4, "closed Help calls makes no request");
});

test("Help calls has a quiet empty state and an old-build unavailable message", async () => {
  const p = await boot({ ...payload(), calls: [] });
  await p.view("calls");
  assert.match(p.html(), /No help calls/);
  p.state.answer = { online: false, error: "Bridge returned HTTP 404: not found" };
  await p.app.hunts.pollHelpCalls(true);
  assert.match(p.html(), /not available in this build/i);
});

test("Help calls escapes names and keeps an offline report visibly stale", async () => {
  const answer = payload();
  answer.calls[0].callerName = '<script>alert("caller")</script>';
  const p = await boot(answer);
  await p.view("calls");
  assert.ok(!p.html().includes("<script>"));
  assert.match(p.html(), /&lt;script&gt;/);
  p.state.answer = { online: false, error: "server stopped" };
  await p.app.hunts.pollHelpCalls(true);
  assert.match(p.html(), /last read/i);
  assert.match(p.html(), /server stopped/);
});

test("bridge calls uses only GET /calls and an explicit all=1 switch", async () => {
  const bridge = new Bridge("unused-test-handshake");
  const requests = [];
  bridge._request = async (...args) => { requests.push(args); return { available: true, calls: [] }; };
  await bridge.calls();
  await bridge.calls({ all: true });
  assert.deepEqual(requests, [["GET", "/calls"], ["GET", "/calls?all=1"]]);
});

test("Help calls declares calls omitted from the bounded read", async () => {
  const p = await boot({ ...payload(), omittedCalls: 20 });
  await p.view("calls");
  assert.match(p.html(), /20 additional calls omitted/);
});
