"use strict";

require("./helpers/testEnv")();

// Playtest 15 Dec item 16: the Production page's 'Materials needed' is the server's own total over EVERY plan on the
// job board (ship orders past the 10th, stockpile kits, goals), the same loop that gives the Jobs tab's 'Minerals
// short'; short built parts are listed beside it ('Components short'). Rows: 12 ship orders + a stockpile kit + a goal
// add up; every mineral in the total equals the Jobs-tab figure; parts short are listed; the page shows the server's
// total (a window that re-summed only goals + ship orders with a plan would miss the rest).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { deriveBoard } = require("../src/_secondary/playerCorporations/jobs/jobBoard");

const TRIT = 34;
const PYE = 35;
const PLATE = 500;
const NAMES = { [TRIT]: "Trit", [PYE]: "Pye", 36: "Mex", 600: "Isogen Pack", [PLATE]: "Hull Plate" };
const staticData = {
  isMineral: (typeID) => [TRIT, PYE, 36].includes(typeID),
  getBlueprintForProduct: () => null,
};
const bill = (typeID, short) => ({ typeID, name: NAMES[typeID], needed: short, inStock: 0, short });
const tree = (short) => ({ typeID: 600, name: "Hull", needed: 1, short: 1, children: [
  { typeID: PLATE, name: "Hull Plate", needed: short, short, blueprint: { typeID: 1500 }, children: [{ typeID: TRIT, name: "Trit", needed: 10, short: 10 }] }] });

function plans() {
  const list = [];
  for (let i = 0; i < 12; i += 1) list.push({ goalID: `ship:${i}`, goalName: `Ship ${i}`, source: "ship", tree: tree(1), bill: [bill(TRIT, 100), bill(PYE, 4)] });
  list.push({ goalID: "stock:600", goalName: "Spare hull", source: "stockpile", tree: tree(2), bill: [bill(TRIT, 50), bill(36, 3)] });
  list.push({ goalID: "g1", goalName: "Goal", source: "project", tree: tree(4), bill: [bill(PYE, 6)] });
  return list;
}

const board = () => deriveBoard({ plans: plans(), staticData, onHand: {}, blueprints: [], reservations: [] });
const shorts = (rows) => Object.fromEntries(rows.map((row) => [row.typeID, row.short]));

test("materials total every plan on the board: 12 ship orders + a stockpile kit + a goal", () => {
  const out = board();
  assert.deepEqual(shorts(out.materials), { [TRIT]: 1250, [PYE]: 54, 36: 3 }, "12x100+50 Trit; 12x4+6 Pye; 3 Mex");
});

test("every mineral in the total equals the Jobs tab's Minerals short", () => {
  const out = board();
  assert.deepEqual(shorts(out.materials), shorts(out.minerals));
});

test("a material that is not a mineral is in the total but not in Minerals short", () => {
  const out = deriveBoard({ plans: [{ goalID: "g", goalName: "G", source: "project", tree: null, bill: [bill(600, 7)] }],
    staticData, onHand: {}, blueprints: [], reservations: [] });
  assert.deepEqual(shorts(out.materials), { 600: 7 });
  assert.deepEqual(out.minerals, []);
});

test("short built parts are listed once with their total (the root build is not a part)", () => {
  const out = board();
  assert.deepEqual(shorts(out.components), { [PLATE]: 12 * 1 + 2 + 4 });
});

// The page shows the server's total, not its own re-sum.
const python = ["python3", "python"].find((name) => {
  const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
  return !run.error && run.status === 0;
});
const skip = python ? false : "python3 is not installed";
const HELPERS = path.join(__dirname, "helpers", "playerCorp");

test("the page draws the server total and the components group", { skip }, () => {
  const out = board();
  const corp = JSON.parse(fs.readFileSync(path.join(HELPERS, "mock_getcorp_plans.json"), "utf8"));
  corp.corp.plans.jobs = { materials: out.materials, components: out.components, minerals: out.minerals };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-mat-"));
  try {
    const file = path.join(dir, "total.json");
    fs.writeFileSync(file, JSON.stringify(corp));
    for (const size of ["large", "medium", "small"]) {
      const run = spawnSync(python, ["-I", path.join(HELPERS, "corp_materials_probe.py"), "--corp", file,
        "--corp-window", path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py"), "--size", size], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const drawn = JSON.parse(run.stdout.trim().split("\n").pop());
      assert.deepEqual(drawn.problems, [], size);
      assert.deepEqual(drawn.overlaps, [], size);
      assert.match(drawn.text, /text="1,250"/, `${size}: Trit total`);
      assert.match(drawn.text, /text="COMPONENTS SHORT"/i, size);
      assert.match(drawn.text, /text="Hull Plate"/, size);
      assert.match(drawn.text, /text="18"/, `${size}: parts short 12+2+4`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
