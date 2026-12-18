"use strict";

require("./helpers/testEnv")();

// P2 of the owner's UI framework request (25 Nov 2026): a page drawn from a layout file.
// lu_ui.py loads layouts/*.json (sent at login as LU_UI_LAYOUTS_JSON, keyed '<page>.<tab>'),
// binds dotted paths into the GetCorp dict, and a page registers a component per block type.
// The pilot is the Corp window's Plans page, goals tab: layouts/production.goals.json.
//
// Rows: the shipped layout loads and validates; the binding engine answers the expressions
// the layout uses and rejects a bad layout before a widget is drawn; the login source carries
// the layout line; and the real window, drawn by the render harness, follows a layout file
// (a probe caption appears) and falls back to its own code when the layout is absent or
// broken. A layout file is data: nothing here starts the EVE client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const UI = path.join(CLIENT, "lu_ui.py");
const LAYOUTS = path.join(CLIENT, "layouts");
const PILOT = path.join(LAYOUTS, "production.goals.json");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const RENDER = path.join(__dirname, "helpers", "playerCorp", "corp_window_render.py");
const luCommand = require(path.join(__dirname, "..", "src", "_secondary", "luCommand", "server"));

// The block types corpWindow.py registers (CorpView.COMPONENTS), pinned here so the shipped
// layout cannot use a type the page does not draw.
const COMPONENTS = [
  "kpis", "scroll", "hint", "line", "empty", "ship_orders", "goal_card", "goal_head", "goal_summary",
  "goal_reason", "goal_ceo_waits", "goal_blockers", "requirements", "bill", "materials_needed",
];

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}

const python = findPython();
const skip = python ? false : "python3 is not installed";

// Runs lu_ui.py the way the client does: one scope, LU_UI_LAYOUTS_JSON set from the payload,
// and the page's own functions (bottleneck, ceo_blockers) stubbed. Prints one JSON line.
const PROBE = `
import io, json, sys
scope = {'__name__': 'lu_layout_check'}
path = sys.argv[1]
exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
payload = io.open(sys.argv[2], encoding='ascii').read()
scope['LU_UI_LAYOUTS_JSON'] = payload
loaded = scope['lu_ui_layouts']()
components = dict((name, True) for name in sys.argv[3].split(','))
functions = {'bottleneck': lambda corp: None, 'ceo_blockers': lambda plans: (plans or {}).get('ceoBlockers') or []}
layout = loaded.get('production.goals')
plans = {'goals': [{'status': 'ready'}, {'status': 'short'}, {'status': 'blocked'}],
         'ceoBlockers': [{'code': 'X'}], 'notice': None}
sample = {'plans': plans, 'corp': {}, 'tab': 'goals'}
def value(expr):
    return scope['lu_ui_eval'](expr, sample, functions)
def problem(layout_value):
    return scope['lu_ui_layout_problem'](layout_value, components, functions)
bad_expr = {'page': 'p', 'tab': 't', 'blocks': [{'type': 'kpis', 'value': '{nope(1)}'}]}
bad_type = {'page': 'p', 'tab': 't', 'blocks': [{'type': 'nope'}]}
bad_when = {'page': 'p', 'tab': 't', 'blocks': [{'type': 'kpis', 'when': 'a == '}]}
mismatch = json.loads(payload)
if mismatch:
    key = list(mismatch)[0]
    mismatch['not.the.key'] = mismatch.pop(key)
print(json.dumps({
    'keys': sorted(loaded),
    'problem': problem(layout) if layout else 'missing',
    'bad_expr': problem(bad_expr),
    'bad_type': problem(bad_type),
    'bad_when': problem(bad_when),
    'broken_payload': scope['lu_ui_layouts']('{not json'),
    'mismatch_keys': sorted(scope['lu_ui_layouts'](json.dumps(mismatch))),
    'values': {
        'len': value('len(plans.goals)'),
        'count': value("count(plans.goals, 'status', 'ready')"),
        'count_any': value("count_any(plans.goals, 'status', ['short', 'blocked'])"),
        'if_true': value("if(len(ceo_blockers(plans)), 'bad')"),
        'if_false': value('if(0, "good")'),
        'cmp': value("plans.goals == plans.goals"),
        'missing': value('plans.notice'),
    },
    'template_raw': scope['lu_ui_template']('{len(plans.goals)}', sample, functions),
    'template_text': scope['lu_ui_template']('show all {len(plans.goals)}', sample, functions),
}))
`;

function payloadOf(layout) {
  return JSON.stringify({ [`${layout.page}.${layout.tab}`]: layout });
}

function readPilot() {
  return JSON.parse(fs.readFileSync(PILOT, "utf8"));
}

test("the Plans page has a shipped layout file, ASCII, with a page, a tab and blocks", () => {
  assert.ok(fs.existsSync(PILOT), "layouts/production.goals.json is the pilot page's layout");
  assert.ok(fs.readFileSync(PILOT).every((byte) => byte < 128), "a layout file is ASCII (the client compiles bytes)");
  const layout = readPilot();
  assert.equal(layout.page, "production");
  assert.equal(layout.tab, "goals");
  assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 2, "the layout lists its blocks");
});

test("lu_ui.py loads the layout, validates it and binds the data paths it names", { skip }, () => {
  const layout = readPilot();
  const file = path.join(os.tmpdir(), `lu-layout-${process.pid}.json`);
  fs.writeFileSync(file, payloadOf(layout));
  try {
    const run = spawnSync(python, ["-I", "-c", PROBE, UI, file, COMPONENTS.join(",")], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const result = JSON.parse(run.stdout.trim().split("\n").pop());
    assert.deepEqual(result.keys, ["production.goals"], "the delivered layout is loaded under its page.tab");
    assert.equal(result.problem, null, "the shipped layout passes the check (every type, function and expression)");
    assert.match(result.bad_expr, /unknown function 'nope'/);
    assert.match(result.bad_type, /unknown block type 'nope'/);
    assert.match(result.bad_when, /expression/);
    assert.deepEqual(result.broken_payload, {}, "a broken payload leaves every page on its own code");
    assert.deepEqual(result.mismatch_keys, [], "a key that is not '<page>.<tab>' is dropped");
    assert.deepEqual(result.values, {
      len: 3, count: 1, count_any: 2, if_true: "bad", if_false: null, cmp: true, missing: null,
    });
    assert.equal(result.template_raw, 3, "one {expression} keeps the value's type");
    assert.equal(result.template_text, "show all 3", "text around an expression is joined");
  } finally {
    fs.unlinkSync(file);
  }
});

test("the Corp page chunk carries the layout line ahead of the page files", () => {
  const layouts = luCommand.readLayouts();
  assert.deepEqual(Object.keys(layouts),
    ["centers.main", "finance.main", "ladders.main", "market.main", "members.fits",
     "members.history", "members.list", "members.skills", "members.summary", "members.work",
     "miners.main",
     "operations.main", "overview.main",
     "production.blockers", "production.goals", "production.jobs", "production.offices",
     "production.stock", "production.work", "programs.main", "queue.copying",
     "queue.orders", "recruitment.main", "settings.divisions", "settings.industry",
     "settings.ships", "settings.wallet"],
    "the shipped layouts reach the server");
  const line = luCommand.readLayoutsSource();
  assert.match(line, /^LU_UI_LAYOUTS_JSON = "/, "the layout rides as one JS string");
  assert.ok(Array.from(line).every((char) => char.charCodeAt(0) < 128), "the delivered line is ASCII");
  const chunk = luCommand.readClientPageSource("corp").text;
  const layoutAt = chunk.indexOf("LU_UI_LAYOUTS_JSON = ");
  const windowAt = chunk.indexOf("def make_corp_window(");
  assert.ok(layoutAt > 0, "the layout line is in the Corp page chunk");
  assert.ok(windowAt > 0, "the Corp window page code is in the chunk");
  assert.ok(layoutAt < windowAt, "the layout line comes before the page files, as the theme line does");
  const source = luCommand.readClientSource();
  assert.equal(source.includes("LU_UI_LAYOUTS_JSON = "), false, "the login module no longer carries the layouts");
  assert.equal(luCommand.CLIENT_SOURCES.length, 5, "the login module is still five files");
});

// The real window, drawn by the render harness (no client): one view, production:goals. With a
// layout whose KPI caption is a probe, the probe must be drawn (the page follows the file);
// with no layout, and with a layout of an unknown block type, the page must draw its own code
// (no probe, no problem). The harness writes every drawn string to LU_RENDER_TEXT.
function renderGoals(layoutPayload) {
  const text = path.join(os.tmpdir(), `lu-layout-text-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
  const env = Object.assign({}, process.env, {
    LU_RENDER_VIEWS: "production:goals",
    LU_RENDER_TEXT: text,
    LU_LAYOUTS_JSON: layoutPayload,
  });
  try {
    const run = spawnSync(python, ["-I", RENDER, CORP_WINDOW], { encoding: "utf8", env, timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout, /^FAIL/m, run.stdout);
    return fs.readFileSync(text, "utf8");
  } finally {
    if (fs.existsSync(text)) fs.unlinkSync(text);
  }
}

// The same single view with LU_RENDER_TREE set: the harness writes the widget tree the page left,
// one JSON line per view, so a row can check what a failed layout draw leaves in the window.
function renderGoalsTree(layoutPayload) {
  const suffix = `${process.pid}-${Math.random().toString(16).slice(2)}`;
  const text = path.join(os.tmpdir(), `lu-layout-text-${suffix}.txt`);
  const treeFile = path.join(os.tmpdir(), `lu-layout-tree-${suffix}.jsonl`);
  const env = Object.assign({}, process.env, {
    LU_RENDER_VIEWS: "production:goals",
    LU_RENDER_TEXT: text,
    LU_RENDER_TREE: treeFile,
    LU_LAYOUTS_JSON: layoutPayload,
  });
  try {
    const run = spawnSync(python, ["-I", RENDER, CORP_WINDOW], { encoding: "utf8", env, timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout, /^FAIL/m, run.stdout);
    const views = fs.readFileSync(treeFile, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line));
    return { text: fs.readFileSync(text, "utf8"), views };
  } finally {
    if (fs.existsSync(text)) fs.unlinkSync(text);
    if (fs.existsSync(treeFile)) fs.unlinkSync(treeFile);
  }
}

test("the Plans page is drawn from its layout file, and falls back when the layout is not usable", { skip }, () => {
  const layout = readPilot();
  const probe = layout.blocks[0].items[0];
  probe.caption = "Zz probe zz";
  const drawn = renderGoals(payloadOf(layout));
  assert.ok(drawn.includes("ZZ PROBE ZZ"), "a caption in the layout file reaches the window");

  const legacy = renderGoals("{}");
  assert.equal(legacy.includes("ZZ PROBE ZZ"), false, "with no layout the page draws its own code");

  const broken = JSON.parse(JSON.stringify(layout));
  broken.blocks.push({ type: "not_a_component" });
  const fallback = renderGoals(payloadOf(broken));
  assert.equal(fallback.includes("ZZ PROBE ZZ"), false, "a layout the page cannot draw falls back to its code");
  assert.ok(fallback.includes("GOALS"), "the fallback draws the page's own KPI captions");
});

// The P2 review's finding 1 (2 Dec 2026): the pre-draw check raised on a value it could not turn
// into a number, and that exception left the page draw, so one hand-edited layout file killed the
// whole Corp window. A layout is data: a bad value is a reason to draw the page's own code.
test("a layout value that is not a number falls back to the page's own code", { skip }, () => {
  const layout = readPilot();
  layout.blocks[0].items[0].caption = "{1.2.3}";
  const drawn = renderGoals(payloadOf(layout));
  assert.ok(drawn.includes("GOALS"), "the page's own KPI captions are drawn");
  assert.equal(drawn.includes("ZZ PROBE ZZ"), false, "the layout that cannot be checked is not drawn");
});

// The P2 review's finding 2: a layout that passes the check but throws while drawing (a repeat
// over a mapping is not a list) flushed self.main, which held the ProductionTabs strip drawn just
// before it. The final tree, not an intermediate one, has to hold the tab labels.
test("a layout that throws at draw time still leaves the tab strip", { skip }, () => {
  const layout = readPilot();
  layout.blocks.push({ type: "repeat", in: "plans", as: "entry", blocks: [{ type: "line", value: "x" }] });
  const { views } = renderGoalsTree(payloadOf(layout));
  const goals = views.find((view) => view.label === "production:goals");
  assert.ok(goals, "the goals view drew");
  const tree = JSON.stringify(goals.tree);
  for (const label of ["Goals", "Blockers", "Hulls &amp; ammo", "Couriers"]) {
    assert.ok(tree.includes(label), `the ${label} tab is in the final tree`);
  }
});
