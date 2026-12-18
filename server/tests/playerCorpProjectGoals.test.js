"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { decodeContributionConfig, interpretConfiguration, listProjectGoals, readGoal } = require("../src/_secondary/playerCorporations/planner/projectGoals");
const { deliverItem, manufactureItem, newerItems, otherBranch } = require("./helpers/playerCorp/goalConfig");

const fromHex = (hex) => Buffer.from(hex, "hex").toString("base64");
const read = (contributionConfig) => readGoal({ goalID: "g", name: "G", desiredProgress: 10, currentProgress: 0, contributionConfig });

test("the bytes a real client sent on gridcheck decode to the right goals", () => {
  // Captured 2026-11-09 from the client's New Project form.
  assert.deepEqual(interpretConfiguration(decodeContributionConfig(fromHex("120b0a090a0208221a03088802")).config),
    { kind: "deliver", method: "deliver_item", typeID: 34, reason: null });
  assert.deepEqual(interpretConfiguration(decodeContributionConfig(fromHex("72111a0f120208011a0208012205120308cb04")).config),
    { kind: "manufacture", method: "install_manufacturing_job", typeID: 587, reason: null });
});

test("the test encoder matches the client's bytes", () => {
  assert.equal(deliverItem([34], 264), fromHex("120b0a090a0208221a03088802"));
  assert.equal(manufactureItem([587]), fromHex("72111a0f120208011a0208012205120308cb04"));
});

test("deliver and manufacture need exactly one item type", () => {
  assert.equal(read(deliverItem([587])).kind, "deliver");
  assert.equal(read(deliverItem([587, 587])).typeID, 587);
  assert.match(read(deliverItem([34, 35])).reason, /2 item types/);
  assert.equal(read(manufactureItem([587])).kind, "manufacture");
  assert.match(read(manufactureItem([], { anyItem: true })).reason, /any manufactured item/);
});

test("the newer item branches read one type; a group or all items is unsupported", () => {
  assert.deepEqual([read(newerItems(37, { types: [34] })).kind, read(newerItems(37, { types: [34] })).typeID], ["deliver", 34]);
  assert.equal(read(newerItems(38, { types: [587] })).kind, "manufacture");
  assert.match(read(newerItems(38, { groups: [25] })).reason, /group/);
  assert.match(read(newerItems(37, { all: true })).reason, /any item/);
});

test("other project types and bad bytes are listed as unsupported with a reason", () => {
  const mine = read(otherBranch(5));
  assert.equal(mine.kind, "unsupported");
  assert.equal(mine.method, "mine_ore");
  assert.match(mine.reason, /"mine_ore" project/);
  assert.match(read("").reason, /no contribution configuration/);
  assert.match(read(Buffer.from([0x12, 0x05, 0x01]).toString("base64")).reason, /did not decode/);
});

test("listProjectGoals keeps only the corp's ACTIVE goals that are not overdue", () => {
  const NOW = 1_700_000_000_000;
  const row = (goalID, name, extra) => ({
    goalID, name, corporationID: 98, state: 1, desiredProgress: 5, currentProgress: 0, contributionConfig: deliverItem([34]), ...extra,
  });
  const rows = [
    row("a", "Closed", { state: 2 }),
    row("b", "Now", { dueAtMs: NOW + 1000 }),
    row("c", "Completed", { state: 3 }),
    row("d", "Expired", { state: 4 }),
    row("e", "Overdue", { dueAtMs: NOW - 1 }),
    row("f", "Theirs", { corporationID: 99 }),
    row("g", "No due", { dueAtMs: 0, currentProgress: 2 }),
    row("h", "Unspecified", { state: 0 }),
  ];
  const goals = listProjectGoals({ listGoals: (id) => { assert.equal(id, 98); return rows; }, corporationID: 98, now: () => NOW });
  assert.deepEqual(goals.map((goal) => goal.name), ["Now", "No due"]);
  assert.deepEqual(goals.map((goal) => goal.quantity), [5, 3]);
  const done = readGoal({ goalID: 9, desiredProgress: 5, currentProgress: 5, contributionConfig: deliverItem([34]) });
  assert.match(done.reason, /no quantity left/);
});
