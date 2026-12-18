"use strict";

// Shared rows for the P4c page layout tests (7 Dec 2026): the Corp window's Finance, Market
// and Work Queue (Orders) pages are drawn from layouts/<page>.<tab>.json with their block
// components in lu_ui.py. Each page's test file passes its spec here:
//
//   registerPageRows({page, key, view, render, fixture, kinds, fallback, order, swap})
//
// Rows: the shipped layout loads and its block order is pinned; the preview tool draws the
// page from the layout and its full text dump equals the dump the legacy page drew (a fixture
// captured from 4466b3dd4 before the migration; at the union merges db44771f6 and
// d53fdaca5 only the nav
// block was refreshed for the 87 line's "My miners" entry - the page body is unchanged);
// with no layout the plain fallback draws; and
// a copy of the layout with two blocks swapped changes the draw order, so a page cannot pass
// by ignoring its file. The preview tool and the render harness run python on the client
// sources; neither starts the EVE client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "..", "..", "src", "_secondary", "luCommand", "client");
const UI = path.join(CLIENT, "lu_ui.py");
const UI_PAGES = path.join(CLIENT, "lu_ui_pages.py");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const PREVIEW = path.join(__dirname, "corp_window_preview.py");
const RENDER = path.join(__dirname, "corp_window_render.py");
const FIXTURES = path.join(__dirname, "..", "..", "fixtures", "playerCorp", "p4c");

// The loader's own block types (corpWindow.py registers these) plus repeat, which the loader
// draws without a page component.
const WINDOW_TYPES = ["empty", "hint", "line", "repeat", "scroll"];

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}

const python = findPython();
const skip = python ? false : "python3 is not installed";

function layoutFile(spec) {
  return path.join(CLIENT, "layouts", `${spec.key}.json`);
}

function readLayout(spec) {
  return JSON.parse(fs.readFileSync(layoutFile(spec), "utf8"));
}

function blockTypes(value, found) {
  if (Array.isArray(value)) {
    for (const item of value) blockTypes(item, found);
  } else if (value && typeof value === "object") {
    if (typeof value.type === "string") found.add(value.type);
    for (const key of Object.keys(value)) {
      if (key !== "type") blockTypes(value[key], found);
    }
  }
  return found;
}

function preview(args) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-p4c-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--corp-window", CORP_WINDOW, "--out", out].concat(args),
      { encoding: "utf8", timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const name = args[args.indexOf("--name") + 1];
    return { stdout: run.stdout, dump: fs.readFileSync(path.join(out, name + ".txt"), "utf8") };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

// The render harness drawing one view with a given layout payload; the text file lists every
// string the page asked a label to draw, in draw order.
function renderView(view, payload) {
  const suffix = `${process.pid}-${Math.random().toString(16).slice(2)}`;
  const text = path.join(os.tmpdir(), `lu-p4c-text-${suffix}.txt`);
  const env = Object.assign({}, process.env, {
    LU_RENDER_VIEWS: view,
    LU_RENDER_TEXT: text,
    LU_LAYOUTS_JSON: JSON.stringify(payload),
  });
  try {
    const run = spawnSync(python, ["-I", RENDER, CORP_WINDOW], { encoding: "utf8", env, timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout, /^FAIL/m, run.stdout);
    // The drawn strings carry markup (<color=...>), so the anchors are found as text,
    // and their order is the draw order.
    return fs.readFileSync(text, "utf8");
  } finally {
    if (fs.existsSync(text)) fs.unlinkSync(text);
  }
}

// The shipped layout set, as the server sends it at login (keyed '<page>.<tab>'), with the
// page under test replaced by the copy being drawn. Every page gets its real layout, so the
// harness's other page checks run on their layout path too.
function shippedLayouts() {
  const layouts = {};
  const dir = path.join(CLIENT, "layouts");
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const layout = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    layouts[`${layout.page}.${layout.tab}`] = layout;
  }
  return layouts;
}

function payloadOf(spec, layout) {
  const layouts = shippedLayouts();
  layouts[spec.key] = layout;
  return layouts;
}

function registerPageRows(spec) {
  test(`the ${spec.page} page has a shipped layout file: ASCII, page, tab and blocks`, () => {
    const file = layoutFile(spec);
    assert.ok(fs.existsSync(file), `layouts/${spec.key}.json is the ${spec.page} page's layout`);
    assert.ok(fs.readFileSync(file).every((byte) => byte < 128),
      "a layout file is ASCII (the client compiles bytes)");
    const layout = readLayout(spec);
    assert.equal(`${layout.page}.${layout.tab}`, spec.key, "the file names its page and tab");
    assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1, "the layout lists its blocks");
  });

  test(`the ${spec.page} layout names only block types the kit draws`, { skip }, () => {
    const layout = readLayout(spec);
    const types = Array.from(blockTypes(layout, new Set())).sort();
    const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_${spec.page === "queue" ? "queue" : spec.page}_components']({}))))
`;
    const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const kinds = run.stdout.trim().split(",").filter(Boolean);
    assert.deepEqual(kinds, spec.kinds,
      `lu_ui_${spec.page === "queue" ? "queue" : spec.page}_components registers the pinned types`);
    for (const type of types) {
      assert.ok(spec.kinds.includes(type) || WINDOW_TYPES.includes(type),
        `the layout uses ${type}, which nothing draws`);
    }
  });

  for (const size of ["large", "small"]) {
    test(`the ${spec.page} page drawn from its layout matches the legacy text dump (${size})`, { skip }, () => {
      const report = preview(["--view", spec.view, "--size", size, "--name", `${spec.fixture}-${size}`]);
      assert.match(report.stdout, new RegExp(`^layout: ${spec.key} applied$`, "m"), report.stdout);
      assert.match(report.stdout, /^problems: 0$/m, report.stdout);
      const fixture = fs.readFileSync(path.join(FIXTURES, `${spec.fixture}-${size}.txt`), "utf8");
      assert.equal(report.dump, fixture,
        `the ${spec.page} page at ${size} draws the same text tree the legacy page drew`);
    });
  }

  test(`with no layout the ${spec.page} page draws its plain fallback`, { skip }, () => {
    const report = preview(["--view", spec.view, "--no-layouts", "--name", spec.fixture + "-fallback"]);
    assert.match(report.stdout, new RegExp(`^layout: ${spec.key} fallback$`, "m"), report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    for (const want of spec.fallback) {
      assert.ok(report.dump.includes(want), `the fallback ${spec.page} page shows ${JSON.stringify(want)}`);
    }
  });

  test(`the ${spec.page} layout drives the block order (two blocks swapped)`, { skip }, () => {
    const layout = readLayout(spec);
    const first = renderView(spec.render, payloadOf(spec, layout));
    const [a, b] = spec.order;
    // The harness's own page checks draw first, with the shipped layouts; the corpora draws
    // follow with the payload under test. The last draws are the ones the payload made.
    assert.ok(first.includes(a) && first.includes(b), "both anchor strings are drawn");
    assert.ok(first.lastIndexOf(a) < first.lastIndexOf(b),
      `the shipped layout draws ${JSON.stringify(a)} before ${JSON.stringify(b)}`);
    const swapped = JSON.parse(JSON.stringify(layout));
    spec.swap(swapped);
    const second = renderView(spec.render, payloadOf(spec, swapped));
    assert.ok(second.includes(a) && second.includes(b), "both anchor strings are drawn after the swap");
    assert.ok(second.lastIndexOf(b) < second.lastIndexOf(a),
      `the swapped layout draws ${JSON.stringify(b)} before ${JSON.stringify(a)}`);
  });
}

module.exports = { registerPageRows };
