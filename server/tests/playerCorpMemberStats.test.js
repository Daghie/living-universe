"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { DAY_MS, MAX_EVENTS, STATS_TABLE, createMemberStats } = require("../src/_secondary/playerCorporations/stats/memberStats");

const START = Date.UTC(2026, 10, 12, 23, 30);

function fakeRepo() {
  const data = new Map();
  const writes = [];
  return {
    data,
    writes,
    read: (table, path) => (data.has(`${table}${path}`) ? { success: true, data: JSON.parse(data.get(`${table}${path}`)) } : { success: false }),
    write: (table, path, value) => {
      writes.push(path);
      data.set(`${table}${path}`, JSON.stringify(value));
      return { success: true };
    },
  };
}

function setup() {
  const clock = { ms: START };
  const timers = [];
  const repo = fakeRepo();
  const stats = createMemberStats({ repo, now: () => clock.ms, setTimer: (fn, ms) => timers.push({ fn, at: clock.ms + ms }) });
  const run = () => {
    for (const timer of timers.splice(0)) if (timer.at <= clock.ms) timer.fn(); else timers.push(timer);
  };
  return { clock, timers, repo, stats, run };
}

test("a day bucket rolls over at midnight UTC", () => {
  const { clock, stats } = setup();
  stats.addWork(1, 7, { work: "mining", day: { earned: 100, windows: 1, oreUnits: { 1230: 50 } }, isk: 100 });
  clock.ms += 40 * 60_000; // 00:10 UTC the next day
  stats.addWork(1, 7, { work: "mining", day: { earned: 30, windows: 1, oreUnits: { 1230: 5, 1228: 2 } }, isk: 30 });
  const view = stats.describe(1, 7, { range: 7 });
  assert.equal(view.days.length, 7);
  assert.deepEqual(view.days.slice(-2), [
    { day: "2026-11-12", earned: 100, windows: 1, oreUnits: { 1230: 50 } },
    { day: "2026-11-13", earned: 30, windows: 1, oreUnits: { 1230: 5, 1228: 2 } },
  ]);
  assert.deepEqual(view.totals, { earned: 130, windows: 2, oreUnits: { 1230: 55, 1228: 2 } });
});

test("days older than 90 fold into one older bucket that 'all' still counts", () => {
  const { clock, stats } = setup();
  stats.addWork(1, 7, { work: "job", day: { jobs: { runs: { 600: 2 }, value: 1000, wage: 10 } } });
  clock.ms += 95 * DAY_MS;
  stats.addWork(1, 7, { work: "job", day: { jobs: { runs: { 600: 1 }, value: 500, wage: 10 } } });
  const all = stats.describe(1, 7, { range: "all" });
  assert.equal(all.days.length, 1, "only the recent day is kept as a day");
  assert.deepEqual(all.totals.jobs, { runs: { 600: 3 }, value: 1500, wage: 20 });
  assert.deepEqual(stats.describe(1, 7, { range: 30 }).totals.jobs, { runs: { 600: 1 }, value: 500, wage: 10 });
});

test("work rolls up for an hour, and another event closes it", () => {
  const { clock, stats } = setup();
  for (let index = 0; index < 3; index += 1) {
    stats.addWork(1, 7, { work: "mining", isk: 100, place: index === 2 ? "Amarr" : "Obe" });
    clock.ms += 15 * 60_000;
  }
  let events = stats.describe(1, 7).events;
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { t: START + 30 * 60_000, kind: "work", text: "3 mining windows · Obe, Amarr", isk: 300 });
  clock.ms += 15 * 60_000; // an hour after the first: a new event
  stats.addWork(1, 7, { work: "mining", isk: 5 });
  assert.equal(stats.describe(1, 7).events.length, 2);
  stats.addEvent(1, 7, { kind: "step", text: "Reached Miner 2" });
  stats.addWork(1, 7, { work: "mining", isk: 5 });
  events = stats.describe(1, 7).events;
  assert.deepEqual(events.map((event) => event.text), ["1 mining window", "Reached Miner 2", "1 mining window", "3 mining windows · Obe, Amarr"]);
  assert.deepEqual(stats.describe(1, 7, { kinds: ["step"] }).events.map((event) => event.kind), ["step"]);
  assert.equal(stats.addEvent(1, 7, { kind: "nonsense" }), false);
});

test("a member keeps the newest 200 events", () => {
  const { stats } = setup();
  for (let index = 0; index < MAX_EVENTS + 25; index += 1) stats.addEvent(1, 7, { kind: "srp", text: `claim ${index}`, isk: index });
  const view = stats.describe(1, 7, { limit: 30, offset: 30 });
  assert.equal(view.eventCount, MAX_EVENTS);
  assert.equal(view.events.length, 30);
  assert.equal(view.events[0].text, `claim ${MAX_EVENTS + 25 - 31}`, "page two starts 30 below the newest");
  assert.equal(stats.describe(1, 7, { limit: 500 }).events.at(-1).text, "claim 25");
});

test("writes are batched: one save per corp per 30 seconds, and a reload reads them back", () => {
  const { clock, repo, stats, run, timers } = setup();
  stats.addWork(1, 7, { work: "haul", day: { hauls: { trips: 1, m3: 300 } } });
  stats.addWork(1, 8, { work: "haul", day: { hauls: { trips: 1, m3: 100 } } });
  run();
  assert.deepEqual(repo.writes.sort(), ["/1/7", "/1/8"]);
  stats.addWork(1, 7, { work: "haul", day: { hauls: { trips: 1, m3: 300 } } });
  run();
  assert.equal(repo.writes.length, 2, "the next save waits 30 seconds");
  clock.ms += 30_000;
  run();
  assert.equal(repo.writes.length, 3);
  assert.equal(timers.length, 0);
  const again = createMemberStats({ repo, now: () => clock.ms });
  assert.deepEqual(again.describe(1, 7, { range: 1 }).totals.hauls, { trips: 2, m3: 600 });
  assert.ok(repo.data.has(`${STATS_TABLE}/1/7`));
});

test("a read that throws leaves the stored row alone", () => {
  const { clock, repo, stats } = setup();
  stats.addWork(1, 7, { work: "haul", day: { hauls: { trips: 1, m3: 300 } } });
  stats.flushAll();
  assert.equal(repo.writes.length, 1);
  let failures = 1;
  const flaky = { ...repo, read: (table, path) => { if (failures > 0) { failures -= 1; throw new Error("disk busy"); } return repo.read(table, path); } };
  const warnings = [];
  const again = createMemberStats({ repo: flaky, now: () => clock.ms, log: { warn: (line) => warnings.push(line) } });
  assert.equal(again.addWork(1, 7, { work: "haul", day: { hauls: { trips: 1, m3: 50 } } }), false);
  assert.equal(warnings.length, 1);
  again.flushAll();
  assert.equal(repo.writes.length, 1, "nothing was written for the member");
  assert.equal(JSON.parse(repo.data.get(`${STATS_TABLE}/1/7`)).days["2026-11-12"].hauls.trips, 1);
  failures = 2; // addEvent and describe both hit it
  assert.equal(again.addEvent(1, 7, { kind: "srp", text: "claim" }), false);
  assert.equal(again.describe(1, 7), null);
  assert.equal(again.addWork(1, 7, { work: "haul", day: { hauls: { trips: 1, m3: 50 } } }), true, "the read works again");
  assert.deepEqual(again.describe(1, 7, { range: 1 }).totals.hauls, { trips: 2, m3: 350 });
  again.flushAll();
  assert.equal(JSON.parse(repo.data.get(`${STATS_TABLE}/1/7`)).days["2026-11-12"].hauls.trips, 2);
});

test("an offset at the end of the list gives an empty page", () => {
  const { stats } = setup();
  for (let index = 0; index < 5; index += 1) stats.addEvent(1, 7, { kind: "srp", text: `claim ${index}` });
  const page = stats.describe(1, 7, { offset: 5 });
  assert.deepEqual(page.events, []);
  assert.equal(page.eventCount, 5);
  assert.equal(page.offset, 5);
  const far = stats.describe(1, 7, { offset: 50 });
  assert.deepEqual(far.events, []);
  assert.equal(far.offset, 5);
  assert.equal(stats.describe(1, 7, { offset: 4 }).events.length, 1);
});

test("flushAll cancels the pending save so the old timer does not save early", () => {
  const { clock, repo, stats, run } = setup();
  stats.addWork(1, 7, { work: "haul", day: { hauls: { trips: 1, m3: 1 } } });
  stats.flushAll();
  assert.equal(repo.writes.length, 1);
  clock.ms += 5_000;
  stats.addWork(1, 7, { work: "haul", day: { hauls: { trips: 1, m3: 1 } } });
  run(); // the timer scheduled before the flush is due now, and does nothing
  assert.equal(repo.writes.length, 1);
  clock.ms += 24_000;
  run();
  assert.equal(repo.writes.length, 1, "still inside 30 seconds of the flush");
  clock.ms += 1_000;
  run();
  assert.equal(repo.writes.length, 2);
});

test("reading an unknown member writes and caches nothing", () => {
  const { clock, repo, stats, run } = setup();
  const view = stats.describe(1, 7, { range: 3 });
  assert.equal(view.since, null);
  assert.equal(view.days.length, 3);
  assert.ok(view.days.every((entry) => Object.keys(entry).join() === "day"));
  assert.deepEqual(view.totals, {});
  assert.deepEqual(view.events, []);
  assert.equal(view.eventCount, 0);
  stats.flushAll();
  run();
  assert.equal(repo.writes.length, 0);
  clock.ms += 60_000;
  stats.addWork(1, 7, { work: "haul", day: { hauls: { trips: 1, m3: 1 } } });
  assert.equal(stats.describe(1, 7).since, START + 60_000, "since is the first record, not the first read");
});

test("an event keeps isk only when it is a number, rounded to cents", () => {
  const { stats } = setup();
  for (const isk of ["", false, null, undefined, "abc", NaN]) stats.addEvent(1, 7, { kind: "srp", text: "no isk", isk });
  stats.addEvent(1, 7, { kind: "srp", text: "rounded", isk: 12.345 });
  stats.addEvent(1, 7, { kind: "srp", text: "string", isk: "5" });
  stats.addEvent(1, 7, { kind: "srp", text: "zero", isk: 0 });
  const events = stats.describe(1, 7, { limit: 20 }).events.reverse();
  assert.ok(events.slice(0, 6).every((event) => !("isk" in event)));
  assert.equal(events[6].isk, 12.35);
  assert.equal(events[7].isk, 5);
  assert.equal(events[8].isk, 0);
});

test("LU: changes waiting for their deferred save are written by the corp runtime's shutdown hook", () => {
  const { flushOnShutdown } = require("../src/_secondary/playerCorporations/wiring");
  const { clock, repo, stats, timers } = setup();
  const hooks = new Map();
  const gameStore = { registerShutdownHook: (name, handler) => { hooks.set(name, handler); return () => hooks.delete(name); } };
  assert.equal(flushOnShutdown(gameStore, "player-corp:member-stats", () => stats.flushAll()), true);
  stats.addEvent(1, 7, { kind: "step", text: "Reached Miner 2" });
  clock.ms += 1000;
  stats.addEvent(1, 7, { kind: "step", text: "Reached Miner 3" });
  const stored = () => JSON.parse(repo.data.get(`${STATS_TABLE}/1/7`) || "null");
  const texts = () => ((stored() || {}).events || []).map((event) => event.text);
  assert.ok(timers.length > 0, "a save is waiting");
  assert.equal(texts().includes("Reached Miner 3"), false, "the second change is not saved yet");
  // The process stops before the timer fires.
  hooks.get("player-corp:member-stats")("SIGTERM");
  assert.ok(texts().includes("Reached Miner 3"), "written at shutdown");
});

test("LU: over gameStore's write rules, a member row loaded from the store and changed is written by flushAll, the deferred save and the shutdown hook", () => {
  const { gameStoreRepo } = require("./helpers/playerCorp/gameStoreRepo");
  const { flushOnShutdown } = require("../src/_secondary/playerCorporations/wiring");
  const repo = gameStoreRepo();
  const clock = { ms: START };
  repo.seed(STATS_TABLE, "/1/7", { since: START - DAY_MS, days: {}, older: {}, events: [{ t: START - DAY_MS, kind: "joined", text: "Joined the corp" }] });
  repo.seed(STATS_TABLE, "/1/8", { since: START - DAY_MS, days: {}, older: {}, events: [{ t: START - DAY_MS, kind: "joined", text: "Joined the corp" }] });
  const timers = [];
  const stats = createMemberStats({ repo, now: () => clock.ms, setTimer: (fn, ms) => timers.push({ fn, at: clock.ms + ms }) });
  const onDisk = (path) => (repo.disk.get(`${STATS_TABLE}${path}`) || {}).events.map((event) => event.text);
  stats.addEvent(1, 7, { kind: "step", text: "Reached Miner 2" });
  stats.flushAll();
  assert.deepEqual(repo.dirty, ["/1/7"], "the changed row is a real write");
  assert.deepEqual(onDisk("/1/7"), ["Joined the corp", "Reached Miner 2"]);
  // The deferred save the timer makes, after a later change to the same row.
  clock.ms += 60_000;
  stats.addEvent(1, 7, { kind: "step", text: "Reached Miner 3" });
  for (const timer of timers.splice(0)) timer.fn();
  assert.deepEqual(repo.dirty, ["/1/7", "/1/7"]);
  assert.deepEqual(onDisk("/1/7"), ["Joined the corp", "Reached Miner 2", "Reached Miner 3"]);
  // A stop: another member's pending change, written by the hook.
  const hooks = new Map();
  flushOnShutdown({ registerShutdownHook: (name, handler) => { hooks.set(name, handler); return () => hooks.delete(name); } }, "player-corp:member-stats", () => stats.flushAll());
  stats.addEvent(1, 8, { kind: "step", text: "Reached Hauler 2" });
  hooks.get("player-corp:member-stats")("SIGTERM");
  assert.deepEqual(repo.dirty.slice(-1), ["/1/8"]);
  assert.deepEqual(onDisk("/1/8"), ["Joined the corp", "Reached Hauler 2"], "survives the stop");
  assert.equal(repo.read(STATS_TABLE, "/1/7").data.events.length, 3, "the store's row is the one written");
});
