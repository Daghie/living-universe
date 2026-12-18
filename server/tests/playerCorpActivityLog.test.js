"use strict";
// b35: the [CorpActivity] lines - what each working corp member did in the last ~10 minutes.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpActivity, MAX_LINES_PER_BATCH } = require("../src/_secondary/playerCorporations/stats/corpActivity");

const MIN = 60_000;
const member = (id, name, corporationID = 98000001) => ({ characterID: id, corporationID, pilot: { characterName: name } });
const mining = (overrides = {}) => ({ activity: "mining", systemID: 30000142, net: 120_000, lp: 0,
  ore: [{ typeID: 1230, typeName: "Veldspar", quantity: 4000 }], ...overrides });
function make() {
  const lines = [];
  return { lines, activity: createCorpActivity({ log: { info: (line) => lines.push(line) } }) };
}

test("a mining window is one line with the ore, quantity and ISK, printed once the ten minutes are up", () => {
  const { lines, activity } = make();
  activity.flush(0); // the first call only sets the clock
  activity.note(member(1, "Mira Miner"), mining(), "Mined in Jita");
  assert.equal(activity.flush(5 * MIN), 0, "nothing inside the interval");
  assert.deepEqual(lines, []);
  assert.equal(activity.flush(10 * MIN), 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[CorpActivity\] corp=98000001 member=Mira Miner: mining \| Mined in Jita \| ore 4,000 x Veldspar \| windows=1 \| isk=120,000$/);
});

test("windows add up between lines, and a mission names the agent and level and the LP", () => {
  const { lines, activity } = make();
  activity.flush(0);
  activity.note(member(2, "Ray Rat"), { activity: "ratting", systemID: 1, net: 50_000, lp: 300, mission: { agentID: 3009, level: 3 } }, "Ran a Level 3 mission");
  activity.note(member(2, "Ray Rat"), { activity: "ratting", systemID: 1, net: 70_000, lp: 200, mission: { agentID: 3009, level: 3 } }, "Ran a Level 3 mission");
  activity.flush(10 * MIN);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /ratting \| mission agent 3009 level 3 \| Ran a Level 3 mission \| windows=2 \| isk=120,000 \| lp=500/);
});

test("members that did nothing collapse into one 'idle xN' line per corporation, with a reason", () => {
  const { lines, activity } = make();
  activity.flush(0);
  for (const id of [11, 12, 13]) activity.note(member(id, `Idle ${id}`), { activity: "none", note: "no system in its base's radius meets its floor" }, "");
  activity.note(member(21, "Busy"), mining(), "Mined");
  activity.flush(10 * MIN);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^\[CorpActivity\] corp=98000001 idle x3 \(e\.g\. no system in its base's radius meets its floor\)$/);
  assert.ok(!lines.some((line) => line.includes("Idle 11")), "idle members get no line of their own");
});

test("a quiet interval prints nothing, and an interval's data is not printed twice", () => {
  const { lines, activity } = make();
  activity.flush(0);
  assert.equal(activity.flush(10 * MIN), 0, "no window, no line");
  activity.note(member(1, "Mira Miner"), mining(), "Mined");
  activity.flush(20 * MIN);
  assert.equal(lines.length, 1);
  assert.equal(activity.flush(30 * MIN), 0, "cleared after the flush");
  assert.equal(lines.length, 1);
});

test("one batch prints at most MAX_LINES_PER_BATCH lines and says how many were left out", () => {
  const { lines, activity } = make();
  activity.flush(0);
  for (let id = 1; id <= MAX_LINES_PER_BATCH + 5; id += 1) activity.note(member(id, `M${String(id).padStart(3, "0")}`), mining(), "Mined");
  assert.equal(activity.flush(10 * MIN), MAX_LINES_PER_BATCH + 1);
  assert.equal(lines.length, MAX_LINES_PER_BATCH + 1);
  assert.match(lines[lines.length - 1], /5 more lines not shown \(limit 30 per batch\)/);
});

test("each corporation gets its own lines", () => {
  const { lines, activity } = make();
  activity.flush(0);
  activity.note(member(1, "A", 98000001), mining(), "Mined");
  activity.note(member(2, "B", 98000002), mining(), "Mined");
  activity.flush(10 * MIN);
  assert.equal(lines.filter((line) => line.includes("corp=98000001 member=A")).length, 1);
  assert.equal(lines.filter((line) => line.includes("corp=98000002 member=B")).length, 1);
});
