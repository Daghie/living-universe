"use strict";

require("./helpers/testEnv")();

// LU Corp UI v2's seam in Tokeiito's LU Command (owner order 10, 22 Nov 2026): luCommand/server.js
// readClientSource() and readClientPageSource(). With luCorpUiMode at tokeiito, missing or
// anything unknown, LU Command must send the LU Corp window unchanged whatever the setting says:
// the login module is the same five files byte for byte, and the Corp page chunk is the same
// page files. Only "ours" swaps the Corp page chunk for our stand-in (the login module only
// changes its LU_CORP_WINDOW_MODE line, which keeps the Corp Neocom button out so v2's own
// module installs the one button). V2 is parked: readMode never says ours until it is unparked.
// The stand-in gives window.py's loader the four methods it calls and opens our window.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const src = path.join(__dirname, "..", "src");
const config = require(path.join(src, "config"));
// The public build ships LU Command OFF, which drops its pieces from the login module (luCommand/server.js withoutCommand);
// this file pins the module "byte for byte", so it asks for Command ON (luHideCommandOps.test.js pins the OFF text).
config.luCommandWindowEnabled = true;
const luCommand = require(path.join(src, "_secondary", "luCommand", "server"));
const { stripPython } = require(path.join(src, "_secondary", "clientDelivery", "clientPythonSource"));

const STAND_IN = path.join(src, "_secondary", "luCorpUi", "client", "luCommandCorpStandIn.py");
const CORP_WINDOW = path.join(src, "_secondary", "luCommand", "client", "corpWindow.py");
const PAGES = path.join(src, "_secondary", "luCommand", "client", "lu_ui_pages.py");
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
// What readClientSource() returns for Tokeiito's window: the mode line, the HUD layouts line
// (P5b: layouts/command.*.json ride in the login module) and the core files.
const before = (mode = "tokeiito") => stripPython([`LU_CORP_WINDOW_MODE = ${JSON.stringify(mode)}`,
  luCommand.readCommandLayoutsSource()]
  .concat(luCommand.CLIENT_SOURCES.map((file) => fs.readFileSync(file, "utf8"))).join("\n"));

function withMode(mode, body) {
  const had = Object.prototype.hasOwnProperty.call(config, "luCorpUiMode");
  const old = config.luCorpUiMode;
  if (mode === undefined) delete config.luCorpUiMode;
  else config.luCorpUiMode = mode;
  try {
    return body();
  } finally {
    if (had) config.luCorpUiMode = old;
    else delete config.luCorpUiMode;
  }
}

test("LU Command's login module is five files; the Corp window rides in the page chunk", () => {
  assert.deepEqual(luCommand.CLIENT_SOURCES.map((file) => path.basename(file)),
    ["lu_ui.py", "window.py", "regionSpread.py", "zoomView.py", "corpLoader.py"]);
  assert.deepEqual(Array.from(luCommand.CLIENT_PAGE_SOURCES.corp.files),
    ["lu_ui_pages.py", "corpWindow.py"]);
});

for (const mode of [undefined, "tokeiito", "both", "lu", "OURS", ""]) {
  test(`mode ${JSON.stringify(mode)}: LU Command sends the tokeiito core byte for byte`, (t) => {
    const expected = before();
    const actual = withMode(mode, () => luCommand.readClientSource());
    t.diagnostic(`sha256 ${sha(actual)} (${Buffer.byteLength(actual)} bytes)`);
    assert.equal(actual, expected);
    assert.equal(actual.includes("def make_corp_window("), false, "no Corp page code in the login module");
  });
}

test("mode ours (stored by an older setting): LU Corp v2 is parked, so LU Command still sends the LU Corp window", () => {
  const actual = withMode("ours", () => luCommand.readClientSource());
  assert.equal(actual, before());
  const corp = withMode("ours", () => luCommand.readClientPageSource("corp"));
  assert.ok(corp.text.includes("def make_corp_window("), "the LU Corp window chunk is served");
  assert.equal(corp.text.includes("class LuCorpUiStandIn(object):"), false, "the v2 stand-in is not sent");
  assert.equal(require("../src/_secondary/luCorpUi/mode").V2_PARKED, true);
});

test("mode ours with the switch on (tests pass the mode): the stand-in replaces the Corp page chunk", () => {
  const source = luCommand.readClientSource("ours");
  assert.equal(source, before("ours"));
  assert.match(source, /^LU_CORP_WINDOW_MODE = "ours"$/m);
  const corp = luCommand.readClientPageSource("corp", "ours");
  assert.ok(corp.text.includes("class LuCorpUiStandIn(object):"), "the stand-in is the chunk");
  assert.equal(corp.text.includes("def make_corp_window("), true, "the stand-in defines make_corp_window");
  assert.equal(corp.text.includes("class CorpView"), false, "the LU Corp window is not sent with v2");
  assert.ok(fs.readFileSync(PAGES, "utf8").length > 0);
  assert.ok(fs.readFileSync(CORP_WINDOW, "utf8").includes("def make_corp_window("));
});

test("mode ours without the stand-in file: both readers fall back to the LU Corp window and its button", () => {
  const original = fs.existsSync;
  fs.existsSync = (file) => (path.resolve(String(file)) === path.resolve(STAND_IN) ? false : original(file));
  try {
    assert.equal(luCommand.clientMode("ours"), "tokeiito");
    assert.equal(luCommand.readClientSource("ours"), before());
    assert.ok(luCommand.readClientPageSource("corp", "ours").text.includes("def make_corp_window("),
      "the LU Corp window chunk is served");
  } finally {
    fs.existsSync = original;
  }
});

test("the stand-in is ASCII", () => {
  assert.ok(/^[\x00-\x7f]*$/.test(fs.readFileSync(STAND_IN, "utf8")));
});

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();

// The loader calls install_neocom, ensure_neocom, open and dispose on what make_corp_window
// returns; the stand-in has to define all four.
const STAND_IN_RUN = `
import sys, types, json
source = sys.stdin.read()
events = []
class FakeSm(object):
    def ScatterEvent(self, name, *args):
        events.append(name)
builtin = types.ModuleType('__builtin__')
sys.modules['__builtin__'] = builtin
scope = {}
exec(compile(source, 'standin', 'exec'), scope)
corp = scope['make_corp_window']({'sm': FakeSm()})
corp.install_neocom(); corp.ensure_neocom()
corp.open()
opened = []
class Controller(object):
    def open(self):
        opened.append(True)
class Module(object):
    controller = Controller()
builtin._lu_client_module_luCorpUi = Module()
corp.open()
corp.dispose()
print(json.dumps({'events': events, 'opened': len(opened)}))
`;

test("the stand-in opens LU Corp UI v2: its controller when installed, else the client event",
  { skip: python ? false : "python3 is not installed" }, () => {
    const run = spawnSync(python, ["-I", "-c", STAND_IN_RUN], { input: fs.readFileSync(STAND_IN, "utf8"), encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").pop()), { events: ["OnLuCorpUiOpen"], opened: 1 });
  });

test("the stand-in defines every method window.py calls on its corp window (read from window.py)", () => {
  const window = fs.readFileSync(path.join(src, "_secondary", "luCommand", "client", "window.py"), "utf8");
  const called = [...new Set([...window.matchAll(/\b(?:owner|self)\.corp\.(\w+)/g)].map((match) => match[1]))].sort();
  assert.ok(called.length >= 4, `window.py calls ${called.join(", ")}`);
  const standIn = fs.readFileSync(STAND_IN, "utf8");
  for (const name of called) assert.ok(new RegExp(`\\n        def ${name}\\(self\\):`).test(standIn), `the stand-in has ${name}()`);
  assert.ok(window.includes("make_lazy_corp_window({"), "window.py builds the lazy Corp handle");
  assert.ok(fs.readFileSync(path.join(src, "_secondary", "luCommand", "client", "corpLoader.py"), "utf8")
    .includes("make_corp_window"), "corpLoader.py builds the window from the page chunk");
});
