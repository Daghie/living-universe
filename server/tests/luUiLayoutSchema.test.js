"use strict";

require("./helpers/testEnv")();

// 92-P5a (owner request 25 Nov 2026, item 1): modders change the LU UI by files only. Rows:
//  1. every shipped layout and theme.json passes the schema check (pinned count: 35 layouts + theme);
//  2. the schema's block types are exactly the types the client registers, and every field a
//     component reads is in the schema (drift guard against the Python);
//  3. broken COPIES of a shipped layout fail with the file and the path (RED rows: unknown block,
//     missing field, wrong type, bad key, unknown function, bad template, bad theme value);
//  4. the CLI exits 1 with "<file>: <path>: <message>" on a broken copy and 0 on a good file;
//  5. every example in docs/LU-UI-MODDING.md passes the check and draws in the headless preview.
// None of this starts the EVE client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const CLIENT = path.join(ROOT, "server", "src", "_secondary", "luCommand", "client");
const TOOL = path.join(ROOT, "tools", "lu-command", "lu-ui-check.js");
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");
const GUIDE = path.join(ROOT, "docs", "LU-UI-MODDING.md");
const { checkLayout, checkTheme, checkFile, shippedFiles, SCHEMA } = require(TOOL);

// 35 = the 20 corp-window layouts of P5a + members.* (6, P4e) + operations.main (P4e) + the eight
// command.* HUD parts (P5b). Pinned: a new layout must come with its schema entries and the guide.
const EXPECTED_LAYOUTS = 35;

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();
const skip = python ? false : "python3 is not installed";

const read = (name) => JSON.parse(fs.readFileSync(path.join(CLIENT, "layouts", name), "utf8"));
const messages = (problems) => problems.map((p) => `${p.path}: ${p.message}`).join("\n");

function tmpDir() {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lu-ui-schema-"));
}

test("every shipped layout and theme.json passes the schema check", () => {
  const files = shippedFiles();
  const layouts = files.filter((f) => f.includes(`${path.sep}layouts${path.sep}`));
  assert.equal(layouts.length, EXPECTED_LAYOUTS, "the shipped layout count is pinned: update it (and the guide) when a layout is added");
  assert.equal(files.length, EXPECTED_LAYOUTS + 1);
  for (const file of files) {
    const problems = checkFile(file);
    assert.deepEqual(problems, [], `${path.basename(file)}:\n${messages(problems)}`);
  }
});

test("the schema block types are exactly the types the client registers", () => {
  const pages = fs.readFileSync(path.join(CLIENT, "lu_ui_pages.py"), "utf8");
  const window = fs.readFileSync(path.join(CLIENT, "corpWindow.py"), "utf8");
  const registered = new Set(["repeat"]);
  for (const match of pages.matchAll(/^ {8}'([a-z_]+)': (?:draw_\w+|lu_ui_\w+\(env\))/gm)) registered.add(match[1]);
  // The HUD's block builders (P5b) are registered in window.py's `self.blocks = {...}` dict.
  const hud = fs.readFileSync(path.join(CLIENT, "window.py"), "utf8");
  const hudDict = /self\.blocks = \{([^}]*)\}/.exec(hud);
  assert.ok(hudDict, "window.py self.blocks dict not found");
  for (const match of hudDict[1].matchAll(/'([a-z_]+)': self\./g)) registered.add(match[1]);
  const components = /COMPONENTS = \(([^)]*)\)/.exec(window);
  assert.ok(components, "corpWindow.py COMPONENTS tuple not found");
  for (const match of components[1].matchAll(/'([a-z_]+)'/g)) registered.add(match[1]);
  assert.ok(registered.size > 120, `found only ${registered.size} registered types`);
  const schema = new Set(Object.keys(SCHEMA.blocks));
  assert.deepEqual([...registered].filter((t) => !schema.has(t)).sort(), [], "registered in Python but missing from lu-ui-schema.json");
  assert.deepEqual([...schema].filter((t) => !registered.has(t)).sort(), [], "in lu-ui-schema.json but not registered in Python");
});

test("every field a component reads is in the schema, and the theme keys match the client defaults", () => {
  const fields = new Set(["type", ...Object.keys(SCHEMA.common)]);
  for (const spec of Object.values(SCHEMA.blocks)) for (const key of Object.keys(spec.fields || {})) fields.add(key);
  for (const file of ["lu_ui_pages.py", "corpWindow.py", "lu_ui.py", "window.py"]) {
    const text = fs.readFileSync(path.join(CLIENT, file), "utf8");
    for (const match of text.matchAll(/\bblock(?:\.get\(|\[)'([A-Za-z_]+)'/g)) {
      assert.ok(fields.has(match[1]), `${file} reads block field '${match[1]}' that lu-ui-schema.json does not list`);
    }
  }
  const keys = require(path.join(ROOT, "tools", "lu-command", "lu-ui-theme-keys.json"));
  const shipped = JSON.parse(fs.readFileSync(path.join(CLIENT, "theme.json"), "utf8"));
  for (const section of Object.keys(keys)) assert.deepEqual(Object.keys(shipped[section]).sort(), [...keys[section]].sort(), `theme section ${section}`);
  if (!skip) {
    const code = "import json,sys\nns={}\nexec(compile(open(sys.argv[1]).read(),'lu_ui.py','exec'),ns)\n" +
      "print(json.dumps({s:sorted(v.keys()) for s,v in ns['LU_UI_THEME_DEFAULTS'].items()}))";
    const run = spawnSync(python, ["-I", "-c", code, path.join(CLIENT, "lu_ui.py")], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const defaults = JSON.parse(run.stdout);
    for (const section of Object.keys(defaults)) assert.deepEqual(defaults[section], [...keys[section]].sort(), `client defaults, ${section}`);
  }
});

// Each row breaks a COPY of a shipped layout one way and wants the path and the reason.
function breakCopy(name, mutate) {
  const layout = read(name);
  mutate(layout);
  return checkLayout(layout, name);
}

const RED_ROWS = [
  ["unknown block type", "miners.main.json", (l) => { l.blocks[0].blocks[3].type = "miners_grup"; },
    /^blocks\[0\]\.blocks\[3\]\.type: unknown block type "miners_grup"/],
  ["missing required binding (repeat.in)", "miners.main.json", (l) => { delete l.blocks[0].blocks[2].in; },
    /^blocks\[0\]\.blocks\[2\]: missing required field "in"/m],
  ["missing required field (hint.value)", "miners.main.json", (l) => { delete l.blocks[0].blocks[0].value; },
    /^blocks\[0\]\.blocks\[0\]: missing required field "value"/m],
  ["wrong type (padTop is text)", "miners.main.json", (l) => { l.blocks[0].blocks[0].padTop = "12"; },
    /^blocks\[0\]\.blocks\[0\]\.padTop: must be a number/m],
  ["bad key (misspelt blocks)", "miners.main.json", (l) => { l.blocks[0].blcoks = l.blocks[0].blocks; delete l.blocks[0].blocks; },
    /blocks\[0\]\.blcoks: unknown field "blcoks"/],
  ["bad enum (line.style)", "centers.main.json", (l) => { l.blocks[0].blocks[2].style = "loud"; },
    /^blocks\[0\]\.blocks\[2\]\.style: must be one of warn, dim, faint/m],
  ["unknown function in a when", "centers.main.json", (l) => { l.blocks[0].blocks[2].when = "bottlenek(corp)"; },
    /^blocks\[0\]\.blocks\[2\]\.when: unknown function "bottlenek"/m],
  ["unclosed template", "miners.main.json", (l) => { l.blocks[0].blocks[0].value = "Miners {groups"; },
    /^blocks\[0\]\.blocks\[0\]\.value: unclosed \{/m],
  ["children are not a list", "miners.main.json", (l) => { l.blocks[0].blocks = {}; },
    /^blocks\[0\]\.blocks: must be a list of blocks/m],
  ["kpi item without value", "production.goals.json", (l) => { delete l.blocks[0].items[1].value; },
    /^blocks\[0\]\.items\[1\]: missing required field "value"/m],
  ["a block with no type", "miners.main.json", (l) => { delete l.blocks[0].blocks[0].type; },
    /^blocks\[0\]\.blocks\[0\]\.type: missing or non-string block type/m],
  ["page and tab do not match the file name", "miners.main.json", (l) => { l.tab = "other"; },
    /^page: file is named miners\.main\.json but page\+tab say miners\.other\.json/m],
  ["no blocks list", "miners.main.json", (l) => { delete l.blocks; }, /^blocks: missing blocks list/m],
];

for (const [label, name, mutate, pattern] of RED_ROWS) {
  test(`RED: a broken copy fails with its path: ${label}`, () => {
    const text = messages(breakCopy(name, mutate));
    assert.match(text, pattern, `the check said:\n${text || "(nothing: it passed)"}`);
  });
}

test("RED: bad theme values and keys fail with their path", () => {
  const theme = JSON.parse(fs.readFileSync(path.join(CLIENT, "theme.json"), "utf8"));
  assert.deepEqual(checkTheme(theme), []);
  const cases = [
    [(t) => { t.colors.accent = "orange"; }, /^colors\.accent: must be a colour string/],
    [(t) => { t.colors.card_rgba = [0.1, 0.2, 0.3]; }, /^colors\.card_rgba: must be \[r, g, b, a\]/],
    [(t) => { t.colors.card_rgba = [0.1, 0.2, 0.3, 4]; }, /^colors\.card_rgba: must be \[r, g, b, a\]/],
    [(t) => { t.colors.acent = "0xffffffff"; }, /^colors\.acent: unknown key "acent"/],
    [(t) => { t.spacing.card_gap = "wide"; }, /^spacing\.card_gap: must be a number/],
    [(t) => { t.colors.tones.warn = ["0xffffb36b"]; }, /^colors\.tones\.warn: must be \["0xaarrggbb"/],
    [(t) => { t.colour = {}; }, /^colour: unknown theme section "colour"/],
  ];
  for (const [mutate, pattern] of cases) {
    const copy = JSON.parse(JSON.stringify(theme));
    mutate(copy);
    const text = messages(checkTheme(copy));
    assert.match(text, pattern, `the check said:\n${text || "(nothing: it passed)"}`);
  }
});

test("the CLI exits 1 naming file and path on a broken copy, 0 on a good one, 2 on no files", () => {
  const dir = tmpDir();
  try {
    const bad = read("miners.main.json");
    delete bad.blocks[0].blocks[2].in;
    bad.blocks[0].blocks[0].type = "no_such_block";
    const badFile = path.join(dir, "miners.main.json");
    fs.writeFileSync(badFile, JSON.stringify(bad, null, 2));
    const red = spawnSync(process.execPath, [TOOL, badFile], { encoding: "utf8" });
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.ok(red.stdout.includes(`${badFile}: blocks[0].blocks[0].type: unknown block type "no_such_block"`), red.stdout);
    assert.ok(red.stdout.includes(`${badFile}: blocks[0].blocks[2]: missing required field "in"`), red.stdout);
    const goodFile = path.join(dir, "centers.main.json");
    fs.copyFileSync(path.join(CLIENT, "layouts", "centers.main.json"), goodFile);
    const green = spawnSync(process.execPath, [TOOL, goodFile], { encoding: "utf8" });
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.match(green.stdout, /checked 1 file\(s\): 1 ok, 0 with problems/);
    const notJson = path.join(dir, "x.json");
    fs.writeFileSync(notJson, "{ nope");
    assert.equal(spawnSync(process.execPath, [TOOL, notJson], { encoding: "utf8" }).status, 1);
    assert.equal(spawnSync(process.execPath, [TOOL], { encoding: "utf8" }).status, 2);
    const shipped = spawnSync(process.execPath, [TOOL, "--shipped"], { encoding: "utf8" });
    assert.equal(shipped.status, 0, shipped.stdout);
    assert.match(shipped.stdout, new RegExp(`checked ${EXPECTED_LAYOUTS + 1} file\\(s\\): ${EXPECTED_LAYOUTS + 1} ok, 0 with problems`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function guideExamples() {
  const text = fs.readFileSync(GUIDE, "utf8");
  const found = [];
  for (const match of text.matchAll(/```json (lu-example(?:-theme)?) ([^\n]*)\n([\s\S]*?)\n```/g)) {
    const attrs = Object.fromEntries(match[2].trim().split(/\s+/).map((pair) => pair.split("=")));
    found.push({ kind: match[1], attrs, body: match[3] });
  }
  return found;
}

test("the guide's examples: each passes the check and draws in the headless preview", { skip }, () => {
  const examples = guideExamples();
  assert.equal(examples.filter((e) => e.kind === "lu-example").length, 3, "three layout examples are pinned");
  assert.equal(examples.filter((e) => e.kind === "lu-example-theme").length, 1, "one theme example is pinned");
  const dir = tmpDir();
  try {
    for (const example of examples) {
      const file = path.join(dir, example.attrs.file);
      fs.writeFileSync(file, example.body);
      const checked = spawnSync(process.execPath, [TOOL, file], { encoding: "utf8" });
      assert.equal(checked.status, 0, `${example.attrs.file}: ${checked.stdout}`);
      if (example.kind === "lu-example-theme") continue;
      const layout = JSON.parse(example.body);
      for (const size of ["large", "small"]) {
        const out = path.join(dir, `out-${example.attrs.file}-${size}`);
        const run = spawnSync(python, ["-I", PREVIEW, "--corp", path.join(__dirname, "helpers", "playerCorp", example.attrs.mock),
          "--view", example.attrs.view, "--size", size, "--layout", file, "--out", out, "--name", "page"], { encoding: "utf8" });
        assert.equal(run.status, 0, `${example.attrs.file} ${size}:\n${run.stdout}${run.stderr}`);
        assert.match(run.stdout, new RegExp(`^layout: ${layout.page}\\.${layout.tab} applied$`, "m"), run.stdout);
        assert.match(run.stdout, /^problems: 0$/m, run.stdout);
        assert.ok(fs.statSync(path.join(out, "page.txt")).size > 0);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RED: a guide example with a typo fails the same run", { skip }, () => {
  const example = guideExamples().find((e) => e.kind === "lu-example" && e.attrs.file === "miners.main.json");
  const dir = tmpDir();
  try {
    const layout = JSON.parse(example.body);
    layout.blocks[0].blocks[1].type = "miners_grup";
    const file = path.join(dir, "miners.main.json");
    fs.writeFileSync(file, JSON.stringify(layout));
    assert.equal(spawnSync(process.execPath, [TOOL, file], { encoding: "utf8" }).status, 1);
    const run = spawnSync(python, ["-I", PREVIEW, "--corp", path.join(__dirname, "helpers", "playerCorp", example.attrs.mock),
      "--view", "miners", "--layout", file, "--out", path.join(dir, "o"), "--name", "page"], { encoding: "utf8" });
    assert.doesNotMatch(run.stdout, /^layout: miners\.main applied$/m, "the preview must refuse the broken layout too");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
