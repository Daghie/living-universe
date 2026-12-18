"use strict";

// The tick profiler's "other(uninstrumented)" bucket is the difference between
// the real scene tick and the sum of its rows, so which rows are allowed into
// that sum decides whether the largest unnamed cost in the tick is visible or
// hidden. It used to sum every row, which double-counted the nested npc.* ones
// and drove "other" to a flat 0.000 behind a Math.max floor while roughly a
// third of a 108 ms tick had no name on it. These cases pin the replacement.

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const { isNestedLabel } = require(
  path.join(__dirname, "../src/space/tickProfiler"),
);

const recorded = (...labels) => new Set(labels);

test("a row whose parent section exists is nested", () => {
  const labels = recorded("npc", "npc.behavior", "npc.think.combat");
  assert.equal(isNestedLabel("npc.behavior", labels), true);
  assert.equal(isNestedLabel("npc.think.combat", labels), true);
});

test("the parent section itself is not nested", () => {
  const labels = recorded("npc", "npc.behavior");
  assert.equal(isNestedLabel("npc", labels), false);
});

test("a dotted label with no recorded ancestor stays top-level", () => {
  // This is the case that matters most: there is no bare "mv" section, so every
  // mv.* row must count toward the total. Deriving ancestry from the dots alone
  // would drop the entire movement lane -- 45 ms of a 108 ms tick -- out of the
  // sum and inflate "other" by exactly that much.
  const labels = recorded(
    "mv.entityLoop",
    "mv.targetLocks",
    "mv.bubbles",
    "mv.broadcast",
  );
  assert.equal(isNestedLabel("mv.entityLoop", labels), false);
  assert.equal(isNestedLabel("mv.bubbles", labels), false);
});

test("nesting is found at a grandparent when the direct parent is unrecorded", () => {
  // npc.think is never recorded on its own, but npc is, so the row is still
  // inside something and must not be counted twice.
  const labels = recorded("npc", "npc.think.combat.modules.weapons");
  assert.equal(isNestedLabel("npc.think.combat.modules.weapons", labels), true);
});

test("the deepest weapons rows are nested under their real parents", () => {
  const labels = recorded(
    "npc",
    "npc.behavior",
    "npc.think.combat",
    "npc.think.combat.modules",
    "npc.think.combat.modules.weapons",
    "npc.think.combat.modules.weapons.range",
    "npc.think.combat.modules.weapons.activate",
  );
  assert.equal(isNestedLabel("npc.think.combat.modules.weapons.range", labels), true);
  assert.equal(isNestedLabel("npc.think.combat.modules.weapons.activate", labels), true);
  assert.equal(isNestedLabel("npc.think.combat.modules.weapons", labels), true);
});

test("a prefix that is not at a dot boundary does not count as a parent", () => {
  // "npc" must not adopt "npcSomething.child" -- they are unrelated sections
  // that happen to share three characters.
  const labels = recorded("npc", "npcSomething.child");
  assert.equal(isNestedLabel("npcSomething.child", labels), false);
});

test("a label with no dots is never nested", () => {
  const labels = recorded("mining", "drone", "crimewatch");
  assert.equal(isNestedLabel("mining", labels), false);
});

test("only the unnested rows sum to the instrumented total", () => {
  // The end-to-end shape of the bug, in miniature: a 100 ms scene tick with
  // 60 ms of real work, half of it re-reported by a child row.
  const rows = [
    { label: "npc", totalMs: 30 },
    { label: "npc.behavior", totalMs: 28 },
    { label: "npc.think.combat", totalMs: 26 },
    { label: "mv.entityLoop", totalMs: 20 },
    { label: "mining", totalMs: 10 },
  ];
  const labels = recorded(...rows.map((row) => row.label));
  const instrumented = rows.reduce(
    (sum, row) => (isNestedLabel(row.label, labels) ? sum : sum + row.totalMs),
    0,
  );
  assert.equal(instrumented, 60);
  assert.equal(100 - instrumented, 40, "the uninstrumented remainder is visible");

  const naive = rows.reduce((sum, row) => sum + row.totalMs, 0);
  assert.equal(naive, 114, "summing every row exceeds the tick it came from");
  assert.equal(
    Math.max(0, 100 - naive),
    0,
    "which is how the old bucket floored at zero and hid the 40 ms",
  );
});
