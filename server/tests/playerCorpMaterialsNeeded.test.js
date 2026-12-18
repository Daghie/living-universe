"use strict";

require("./helpers/testEnv")();

// Playtest 15 Dec item 7: the Production page's Goals tab ends with a small "Materials needed" section: one line
// per material with the TOTAL short across ALL goals' bills (the bill data the page already draws: no new server
// logic). Rows: the probe draws the page from the shipped layout at all three window sizes (0 problems, 0 crossing
// texts), and with no layout (the plain fallback) draws the same section; a material that is short in two goals
// is added up once; a fully stocked bill adds nothing; nothing short = no section.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_materials_probe.py");
const MOCK = path.join(__dirname, "helpers", "playerCorp", "mock_getcorp_plans.json");

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();
const skip = python ? false : "python3 is not installed";

function draw(size, { corp = MOCK, window = CORP_WINDOW, extra = [] } = {}) {
  const run = spawnSync(python, ["-I", PROBE, "--corp", corp, "--corp-window", window, "--size", size, ...extra], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

// The mock's goals: Tritanium short 60,000 (goal 1) + 25,000 (goal 2), Mexallon short 5,000, Pyerite and the
// third goal fully stocked.
const lineOf = (text, name) => text.split("\n").filter((line) => line.includes(`text="${name}"`));

for (const size of ["large", "medium", "small"]) {
  test(`${size}: Materials needed lists each short material once with its total, last on the Goals tab`, { skip }, () => {
    const drawn = draw(size);
    assert.deepEqual(drawn.problems, []);
    assert.deepEqual(drawn.overlaps, [], "no text crosses another in its row");
    const lines = drawn.text.split("\n").filter((line) => line.includes("text="));
    const head = lines.findIndex((line) => /text="MATERIALS NEEDED"/i.test(line));
    assert.ok(head >= 0, "the section is drawn");
    assert.equal(lines.filter((line) => /text="MATERIALS NEEDED"/i.test(line)).length, 1, "drawn once");
    const after = lines.slice(head + 1).join("\n");
    assert.match(after, /text="Tritanium"/);
    assert.match(after, /text="85,000"/, "60,000 + 25,000");
    assert.match(after, /text="Mexallon"/);
    assert.match(after, /text="5,000"/);
    assert.ok(!/text="Pyerite"/.test(after), "a fully stocked material is not listed");
    assert.ok(!/text="(Venture|Everything)/.test(after), "nothing from the goals comes after the section");
    assert.equal(lineOf(after, "Tritanium").length, 1, "one line per material");
  });
}

test("the plain fallback (no layout) draws the same section", { skip }, () => {
  const drawn = draw("large", { extra: ["--no-layouts"] });
  assert.deepEqual(drawn.problems, []);
  assert.match(drawn.text, /text="MATERIALS NEEDED"/i);
  assert.match(drawn.text, /text="85,000"/);
  assert.deepEqual(drawn.overlaps, []);
});

test("nothing short: no section", { skip }, () => {
  const corp = JSON.parse(fs.readFileSync(MOCK, "utf8"));
  for (const goal of corp.corp.plans.goals) for (const line of (goal.plan && goal.plan.bill) || []) line.short = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-mat-"));
  try {
    const file = path.join(dir, "stocked.json");
    fs.writeFileSync(file, JSON.stringify(corp));
    const drawn = draw("large", { corp: file });
    assert.deepEqual(drawn.problems, []);
    assert.ok(!/MATERIALS NEEDED/i.test(drawn.text), "no short line, no section");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
