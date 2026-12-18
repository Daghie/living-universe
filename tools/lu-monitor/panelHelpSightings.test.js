"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFakeDocument, mountModules } = require("./panelDom");
const NOW = 1_770_000_000_000;

test("Help calls shows sightings without inventing wings and names each hunt wing's real player", async () => {
  const { document, nodes, listeners } = createFakeDocument();
  const answer = { online: true, available: true, serverTime: NOW, calls: [],
    sightings: [{ characterID: 901, characterName: "Player A", factionName: "Guristas Pirates",
      systemID: 12, system: { systemID: 12, systemName: "Sighting system" }, sightedAtMs: NOW - 20_000,
      reporterFlightID: "reporter", reporterName: "Reporting wing", huntStarted: false }],
    hunts: [{ huntID: "hunt-1", factionName: "Guristas Pirates", phase: "stalking", wings: [{
      flightID: "scout", label: "Actual extra scout", reason: "sighted (hunt)", phase: "stalking",
      targetCharacterID: 902, targetName: "Player B", status: "travelling", jumpsRemaining: 1, etaMs: 45_000,
      current: { systemID: 11, systemName: "Start" }, destination: { systemID: 12, systemName: "Target" },
    }] }],
  };
  const context = { console, Date, Math, JSON, URL, URLSearchParams, document,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0,
    fetch: async () => ({ ok: true, json: async () => answer }),
  };
  const app = await mountModules("hunts.js", context);
  for (const fn of listeners.get("terrbar:click")) fn({ target: { closest: selector =>
    selector === "button[data-terrview]" ? { dataset: { terrview: "calls" } } : null } });
  await new Promise(resolve => setImmediate(resolve));
  const html = () => nodes.get("terrbody").innerHTML;
  for (const text of ["Sighted", "Player A", "Sighting system", "Reporting wing", "no hunt", "Actual extra scout", "Player B", "sighted (hunt)", "stalking"])
    assert.ok(html().includes(text), text);
  answer.sightings = [];
  await app.hunts.pollHelpCalls(true);
  assert.match(html(), /Actual extra scout/);
  assert.ok(!html().includes("Reporting wing"), "a live hunt does not require the expired sighting");
});

test("a secondary target's sighting displays its real response even when the legacy leader-only field is false", async () => {
  const { document, nodes, listeners } = createFakeDocument();
  const answer = { available: true, calls: [], hunts: [], sightings: [{
    characterID: 902, characterName: "Player B", factionName: "Guristas Pirates",
    system: { systemID: 12, systemName: "Target" }, sightedAtMs: NOW,
    reporterFlightID: "reporter", reporterName: "Reporter", huntStarted: false, responseActive: true,
  }] };
  await mountModules("hunts.js", { console, Date, Math, JSON, URL, URLSearchParams, document,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0,
    fetch: async () => ({ ok: true, json: async () => answer }),
  });
  for (const fn of listeners.get("terrbar:click")) fn({ target: { closest: selector =>
    selector === "button[data-terrview]" ? { dataset: { terrview: "calls" } } : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(nodes.get("terrbody").innerHTML, /Player B/);
  assert.match(nodes.get("terrbody").innerHTML, /hunt active/);
  assert.ok(!nodes.get("terrbody").innerHTML.includes(">no hunt</td>"));
});
