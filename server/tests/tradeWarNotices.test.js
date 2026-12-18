"use strict";

// Market lane C: the trade-war news line rules (factionMarkets/warNotices.js). Pure: a seen map and rows
// in, the lines and transitions out. The stage around them only supplies state and the chat call.
//
// RED on dev before this lane: warNotices.js does not exist there, so this file cannot load.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const warNotices = require("../src/_secondary/factionMarkets/warNotices");

const OPEN = { id: "tw:1", status: "open", factionID: 500001, factionName: "Caldari State",
  enemyFactionID: 500002, enemyFactionName: "Minmatar Republic", regionID: 10000002, goods: 20,
  spentPercent: 35.5, closeReason: null, score: { total: 120 } };
const CLOSED = { ...OPEN, id: "tw:2", status: "closed", closeReason: "BUDGET", score: { total: 44 } };

test("C-news-1 a campaign first seen open is news; first seen closed is history", () => {
  assert.deepEqual(warNotices.diffCampaigns(new Map(), [OPEN, CLOSED]).map(row => row.id), ["tw:1"]);
});

test("C-news-2 each transition is announced once, and a repeat is silent", () => {
  const seen = new Map([["tw:1", "open"], ["tw:2", "open"]]);
  assert.deepEqual(warNotices.diffCampaigns(seen, [OPEN, { ...CLOSED }]).map(row => row.id), ["tw:2"]);
  const closedSeen = new Map([["tw:1", "open"], ["tw:2", "closed"]]);
  assert.deepEqual(warNotices.diffCampaigns(closedSeen, [OPEN, CLOSED]), []);
});

test("C-news-3 the open line names both sides, the region, goods and budget share", () => {
  const line = warNotices.noticeLine(OPEN, "The Forge");
  assert.match(line, /^\[Trade war\] Caldari State opens a trade war on Minmatar Republic in The Forge: 20 goods contested, 35.5% of its budget committed\.$/);
});

test("C-news-4 the close line says why and how much the market moved", () => {
  assert.equal(warNotices.noticeLine(CLOSED, "The Forge"),
    "[Trade war] Caldari State's trade war in The Forge has ended (budget). 44 units moved by the market.");
});

test("C-news-5 the speaker is a pilot of that faction, in-region first, then any of the faction", () => {
  const flights = {
    far: { flightID: "far", homeFactionID: 500001, currentSystemID: 30000001, actorIDs: ["a1"] },
    near: { flightID: "near", homeCorporationID: 7, currentSystemID: 30000002, actorIDs: ["a2"] },
    enemy: { flightID: "enemy", homeFactionID: 500002, currentSystemID: 30000002, actorIDs: ["a3"] },
  };
  const actors = {
    a1: { pilot: { characterID: 101, characterName: "Far Pilot" }, corporationID: 7 },
    a2: { pilot: { characterID: 102, characterName: "Near Pilot" }, corporationID: 7 },
    a3: { pilot: { characterID: 103, characterName: "Enemy Pilot" }, corporationID: 8 },
  };
  const deps = { factionOfFlight: flight => Number(flight.homeFactionID) || (flight.homeCorporationID === 7 ? 500001 : 500002),
    regionOfSystem: systemID => (Number(systemID) === 30000002 ? 10000002 : 10000009) };
  const speaker = warNotices.selectSpeaker({ flights, actors }, 500001, 10000002, deps);
  assert.equal(speaker.characterID, 102, "the pilot already in the war region speaks");
  assert.equal(speaker.characterName, "Near Pilot");
  assert.equal(speaker.solarSystemID, 30000002);
  const fallback = warNotices.selectSpeaker({ flights, actors }, 500001, 10000001, deps);
  assert.ok([101, 102].includes(fallback.characterID), "outside the region any pilot of the faction can speak");
  assert.equal(warNotices.selectSpeaker({ flights: { enemy: flights.enemy }, actors }, 500001, 10000002, deps), null,
    "no pilot of the faction: no notice, never a made-up character");
});
