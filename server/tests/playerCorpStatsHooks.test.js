"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberStats, setActiveMemberStats } = require("../src/_secondary/playerCorporations/stats/memberStats");
const hooks = require("../src/_secondary/playerCorporations/stats/statsHooks");
const { createMemberWatch } = require("../src/_secondary/playerCorporations/stats/memberWatch");

function withStats(fn) {
  const stats = createMemberStats({ repo: { read: () => ({ success: false }), write: () => ({ success: true }) },
    setTimer: () => null });
  setActiveMemberStats(stats);
  try {
    fn(stats);
  } finally {
    setActiveMemberStats(null);
  }
}

test("a mining window records earned, the ore by type and a work event", () => {
  withStats((stats) => {
    hooks.recordWindow({ corporationID: 1, characterID: 7, activity: "mining", gross: 394000 },
      { ore: [{ typeID: 1230, quantity: 500 }, { typeID: 1230, quantity: 20 }, { typeID: 1228, quantity: 3 }], place: "Obe" });
    hooks.recordWindow({ corporationID: 1, characterID: 7, activity: "ratting", gross: 100, kills: 4 });
    hooks.recordWindow({ corporationID: 1, characterID: 7, activity: "exploration", gross: 50 });
    const view = stats.describe(1, 7, { range: 1 });
    assert.deepEqual(view.totals, { earned: 394150, windows: 3, oreUnits: { 1230: 520, 1228: 3 }, combat: { kills: 4, bounties: 100 } });
    assert.deepEqual(view.events.map((event) => event.text), ["1 combat window", "1 mining window · Obe"],
      "an exploration window adds to the day only: its sites are their own events");
  });
});

test("jobs, science, hauls and sites go to their day parts", () => {
  withStats((stats) => {
    hooks.recordJob(1, 7, { science: false, kind: "manufacture", typeID: 600, units: 2, wage: 10000 });
    hooks.recordJob(1, 7, { science: true, kind: "copy", typeID: 600, wage: 5000 });
    hooks.recordHaul(1, 7, { m3: 1200, reward: 300000, place: "Jita" });
    hooks.recordSite(1, 7, { items: 6, place: "Obe" });
    const view = stats.describe(1, 7, { range: 1 });
    const totals = view.totals;
    assert.deepEqual(view.events.filter((event) => /job/.test(event.text)).map((event) => [event.text, event.isk]),
      [["1 science job", 5000], ["1 job", 10000]], "a science job's work event carries its wage like a manufacturing job's");
    assert.deepEqual(totals.jobs, { runs: { 600: 2 }, wage: 15000 });
    assert.deepEqual(totals.science, { copies: 1 });
    assert.deepEqual(totals.hauls, { trips: 1, m3: 1200 });
    assert.deepEqual(totals.explore, { sites: 1, lootItems: 6 });
  });
});

test("a hook without a store, or with bad input, does nothing and never throws", () => {
  setActiveMemberStats(null);
  hooks.recordWindow({ corporationID: 1, characterID: 7, activity: "mining" });
  withStats((stats) => {
    hooks.recordWindow(null);
    hooks.recordEvent(1, 7, "nonsense", "x");
    assert.equal(stats.describe(1, 7).eventCount, 0);
  });
});

test("the member watch records career, step, new ships and training changes, not the first sight", () => {
  const events = [];
  const member = { characterID: 7, corporationID: 1, state: "active", careerRole: "miner", hangar: [{ hullID: "a", name: "Venture" }] };
  let info = { careerTitle: "Miner", step: { step: 1, label: "Miner 1 (Venture)" }, training: { typeID: 3386, level: 3, name: "Mining" } };
  const levels = { 3386: 2 }; // what the member has actually trained, driven by the test
  const watch = createMemberWatch({
    listMembers: () => [member, { characterID: 8, state: "departed" }],
    describe: () => ({ ...info, levelOf: (typeID) => levels[typeID] || 0 }),
    record: (corporationID, characterID, kind, text) => events.push([characterID, kind, text]),
  });
  watch.poll();
  assert.deepEqual(events, []);
  levels[3386] = 3;
  info = { ...info, step: { step: 2, label: "Miner 2 (Pioneer)" }, training: { typeID: 3386, level: 4, name: "Mining" } };
  member.hangar = [...member.hangar, { hullID: "b", name: "Pioneer" }];
  watch.poll();
  assert.deepEqual(events.splice(0), [
    [7, "step", "Reached Miner 2 (Pioneer)"], [7, "ship_taken", "Took a Pioneer"], [7, "training_done", "Trained Mining III"]]);
  // A career change moves training on while Mining is still below IV: nothing was trained.
  member.careerRole = "hauler";
  info = { ...info, careerTitle: "Hauler", training: { typeID: 3340, level: 1, name: "Industry" } };
  watch.poll();
  assert.deepEqual(events.splice(0), [
    [7, "career", "Career changed to Hauler"], [7, "training_started", "Started training Industry"]]);
  watch.poll();
  assert.deepEqual(events, []);
  // Industry reached I and the next step is Mining IV, which the member did finish before the switch.
  levels[3340] = 1;
  info = { ...info, training: { typeID: 3386, level: 4, name: "Mining" } };
  watch.poll();
  assert.deepEqual(events.splice(0), [[7, "training_done", "Trained Industry I"], [7, "training_started", "Started training Mining"]]);
  levels[3386] = 4;
  info = { ...info, training: { typeID: 3340, level: 2, name: "Industry" } };
  watch.poll();
  assert.deepEqual(events.splice(0), [[7, "training_done", "Trained Mining IV"], [7, "training_started", "Started training Industry"]]);
});

test("the member watch records a step once: catching up after a plan edit is not reaching it again", () => {
  const events = [];
  const member = { characterID: 7, corporationID: 1, state: "active", careerRole: "miner", hangar: [] };
  let step = 3;
  const watch = createMemberWatch({
    listMembers: () => [member],
    describe: () => ({ careerTitle: "Miner", step: { step, label: `Miner ${step}` }, training: null }),
    record: (corporationID, characterID, kind, text) => events.push([kind, text]),
  });
  watch.poll();
  step = 2; // a plan gained a skill and the member fell back a step
  watch.poll();
  step = 3; // caught up
  watch.poll();
  assert.deepEqual(events, []);
  step = 4;
  watch.poll();
  assert.deepEqual(events, [["step", "Reached Miner 4"]]);
});
