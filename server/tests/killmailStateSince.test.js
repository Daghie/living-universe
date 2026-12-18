"use strict";

// killmailState.listKillmailsSince: the read the LU Monitor's battle reports
// poll. It walks the newest records down to a time bound and clones only those,
// so a reader asking "anything new?" never copies the whole table.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const killmailState = require(path.join(__dirname, "../src/services/killmail/killmailState"));

const FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000n;
const filetime = (ms) => String((BigInt(ms) + FILETIME_EPOCH_OFFSET_MS) * 10_000n);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// The store is shared by the whole file and reset does not empty it, so each
// case writes its own later day and reads relative to what it wrote.
let nextDay = Date.parse("2026-09-01T00:00:00Z");

function seed(count) {
  const startMs = nextDay;
  nextDay += DAY;
  const killIDs = [];
  for (let index = 0; index < count; index += 1) {
    const result = killmailState.createKillmailRecord({
      killTime: filetime(startMs + index * MINUTE),
      solarSystemID: 30000142,
      victimShipTypeID: 587,
      victimCorporationID: 1000001,
      attackers: [],
      items: [],
    });
    assert.ok(result && result.killID > 0, JSON.stringify(result));
    killIDs.push(result.killID);
  }
  return { startMs, killIDs };
}

test("returns the records at or after the bound, newest first, and nothing older", () => {
  const { startMs, killIDs } = seed(10);
  const recent = killmailState.listKillmailsSince(filetime(startMs + 7 * MINUTE));
  assert.deepEqual(recent.map((record) => record.killID), killIDs.slice(7).reverse());
  assert.equal(killmailState.listKillmailsSince(filetime(startMs + DAY)).length, 0);
});

test("honours a limit, and returns copies rather than the stored records", () => {
  const { startMs, killIDs } = seed(5);
  const two = killmailState.listKillmailsSince(filetime(startMs), { limit: 2 });
  assert.deepEqual(two.map((record) => record.killID), killIDs.slice(3).reverse());
  two[0].solarSystemID = 1;
  assert.equal(killmailState.listKillmailsSince(filetime(startMs), { limit: 1 })[0].solarSystemID, 30000142);
});

test("a bound that is not a FILETIME reads as the start of time rather than throwing", () => {
  const { killIDs } = seed(3);
  const all = killmailState.listKillmailsSince("not a time");
  assert.ok(all.length >= 3);
  assert.deepEqual(all.slice(0, 3).map((record) => record.killID), killIDs.slice().reverse());
  assert.equal(killmailState.listKillmailsSince(undefined).length, all.length);
});
