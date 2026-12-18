"use strict";

require("./helpers/testEnv")();

// Runs test/helpers/playerCorp/corp_window_check.py on luCommand/client/corpWindow.py: it compiles the
// whole file, rejects Python 3-only syntax and runs the plain helpers. The client is
// Python 2.7; this uses whichever python3 is installed, and skips when there is none.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { CORP_WINDOW_FILE } = require("../src/_secondary/playerCorporations/luCommandBridge");

const CHECK_SCRIPT = path.join(__dirname, "helpers", "playerCorp", "corp_window_check.py");

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}

const python = findPython();
const skip = python ? false : "python3 is not installed";

test("corpWindow.py passes the Python check", { skip }, () => {
  const run = spawnSync(python, ["-I", CHECK_SCRIPT, CORP_WINDOW_FILE], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

// Draws every page and presses every control against stand-in widgets (test/helpers/playerCorp/corp_window_render.py).
const RENDER_SCRIPT = path.join(__dirname, "helpers", "playerCorp", "corp_window_render.py");

test("every LU Corp page draws and every control runs without an error", { skip }, () => {
  const run = spawnSync(python, ["-I", RENDER_SCRIPT, CORP_WINDOW_FILE], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

// Owner 8 Dec: the Ladders page draws the server's PI blocker line (`piLine`:
// the reason in plain words, then who is a PI pilot and its step). The sample
// corp in the render harness carries one; the line must reach a label.
test("the Ladders page draws the PI blocker line and its PI pilots", { skip }, () => {
  const textPath = path.join(os.tmpdir(), `corp-window-drawn-${process.pid}.txt`);
  const run = spawnSync(python, ["-I", RENDER_SCRIPT, CORP_WINDOW_FILE], {
    encoding: "utf8", env: { ...process.env, LU_RENDER_TEXT: textPath },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const drawn = fs.readFileSync(textPath, "utf8");
  fs.rmSync(textPath, { force: true });
  assert.match(drawn, /No \[Auto Corp\] PI 1 fit; PI pilots have no PI ship; PI pilots: Pilot One \(step 2\), Pilot Two \(step 1\)/,
    "the PI blocker and pilots line is on the Ladders page");
});

// Owner playtest 15 Dec, item 3: the Ladders page always shows a PI row (status, pilots with steps,
// last pickup with its output, next pickup). Blocked: the reason stays, plus last and next.
test("the Ladders page PI row shows the reason, the pilots, the last pickup and the next one", { skip }, () => {
  const textPath = path.join(os.tmpdir(), `corp-window-pirow-${process.pid}.txt`);
  const run = spawnSync(python, ["-I", RENDER_SCRIPT, CORP_WINDOW_FILE], {
    encoding: "utf8", env: { ...process.env, LU_RENDER_TEXT: textPath },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const drawn = fs.readFileSync(textPath, "utf8");
  fs.rmSync(textPath, { force: true });
  assert.match(drawn, /PI blocked: No \[Auto Corp\] PI 1 fit; PI pilots have no PI ship; PI pilots: Pilot One \(step 2\), Pilot Two \(step 1\)/);
  assert.match(drawn, /Last pickup \d\d \w{3} \d\d:\d\d: 1,234 units, tax 56 ISK \(Sky I\)\. Next pickup \d\d \w{3} \d\d:\d\d \(Sky II\)/);
});

// The row's text for each state, from the page function itself (cut out of lu_ui_pages.py).
test("the PI row text: running, none, due and on its way", { skip }, () => {
  const source = fs.readFileSync(path.join(path.dirname(CORP_WINDOW_FILE), "lu_ui_pages.py"), "utf8");
  const start = source.indexOf("def corp_pi_row_lines");
  const end = source.indexOf("# Playtest-1 B (14 Dec)", start);
  assert.ok(start > 0 && end > start, "corp_pi_row_lines is in lu_ui_pages.py");
  const code = `
corp_day = lambda at: 'D'
corp_clock = lambda at: 'C'
${source.slice(start, end)}
import json
run = {'state': 'running', 'pilots': [{'name': 'Ann', 'step': 2}], 'last': None, 'next': None, 'flying': []}
out = {}
out['none'] = corp_pi_row_lines({'state': 'none', 'pilots': []}, 5)
out['running'] = corp_pi_row_lines(dict(run, last={'at': 1, 'carried': 10, 'tax': 0, 'planet': 'P1'},
                                        next={'at': 9, 'due': False, 'planet': 'P2'}), 5)
out['due'] = corp_pi_row_lines(dict(run, next={'at': 3, 'due': True, 'planet': 'P2'}), 5)
out['flying'] = corp_pi_row_lines(dict(run, flying=['Ann: on a PI pickup at P2']), 5)
print(json.dumps(out))
`;
  const result = spawnSync(python, ["-I", "-c", code], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.none, ["PI: no PI pilots yet", null]);
  assert.deepEqual(out.running, ["PI running; PI pilots: Ann (step 2)", "Last pickup D C: 10 units (P1). Next pickup D C (P2)"]);
  assert.deepEqual(out.due, ["PI running; PI pilots: Ann (step 2)", "No pickup yet. Next pickup due now (P2)"]);
  assert.deepEqual(out.flying, ["PI running; PI pilots: Ann (step 2)", "No pickup yet. Pickup on its way"]);
});
