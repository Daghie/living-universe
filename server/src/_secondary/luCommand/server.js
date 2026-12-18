"use strict";

// LU Command: registers the luCommand RPC service and the client window that calls it. The
// window reaches the client at login through clientDelivery.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const config = require(path.join(__dirname, "..", "..", "config"));
const log = require(path.join(__dirname, "..", "..", "utils", "logger"));
const { getDefaultClientLoginDelivery } = require(path.join(__dirname, "..", "clientDelivery", "clientLoginDelivery"));
const { stripPython } = require(path.join(__dirname, "..", "clientDelivery", "clientPythonSource"));
const { readMode } = require(path.join(__dirname, "..", "luCorpUi", "mode"));
const {
  MODULE_ID,
  SERVICE_NAME,
  VERSION,
  createDefaultLuCommandService,
  setActiveService,
} = require(path.join(__dirname, "luCommandService"));

// One client module from five files: lu_ui.py's widget kit and layout engine comes first, then
// window.py's install(), regionSpread.py, zoomView.py, and corpLoader.py last (the lazy Corp
// page loader and its Neocom button). The Corp window's own page code is NOT here: it rides in
// the Corp page chunk below, fetched on the first Corp window open, so the login module keeps
// room for later pages. The files are evaluated as one module; a Python import of a second file
// cannot work.
const CLIENT_SOURCES = ["lu_ui.py", "window.py", "regionSpread.py", "zoomView.py", "corpLoader.py"]
  .map((name) => path.join(__dirname, "client", name));

// The Corp page chunk: one reply to the luCommand service's GetClientPage, holding the page
// components (lu_ui_pages.py), the Corp window (corpWindow.py) and the theme and layout lines,
// exactly as the files used to ride in the login module. The page name picks a fixed entry
// here; no request value ever becomes a file path.
const CLIENT_PAGE_SOURCES = Object.freeze({
  corp: Object.freeze({ files: Object.freeze(["lu_ui_pages.py", "corpWindow.py"]), theme: true, layouts: true }),
});

// One theme file beside the kit: colours, fonts, spacing and icons. Its text rides ahead of the
// page sources as LU_UI_THEME_JSON, so a modder edits theme.json and the next Corp open shows
// it; the kit merges it over its defaults. A missing, unreadable, non-ASCII or non-JSON file
// sends '' and the kit's defaults (the window's current values) stand.
const THEME_FILE = path.join(__dirname, "client", "theme.json");
function readThemeSource() {
  let raw = "";
  try {
    raw = fs.readFileSync(THEME_FILE, "utf8");
    JSON.parse(raw);
  } catch (error) {
    raw = "";
  }
  if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(raw)) return "LU_UI_THEME_JSON = ''";
  return `LU_UI_THEME_JSON = ${JSON.stringify(raw)}`;
}

// Layout files, one JSON per page+tab in client/layouts: a layout names its page and tab, so
// the set rides as one object keyed '<page>.<tab>' (LU_UI_LAYOUTS_JSON), ahead of the page
// sources. The client reads a page from its layout when one is present. Read at each Corp page
// fetch, like the theme: a file that is not ASCII, not JSON, or not a layout object is left
// out, and that page keeps drawing from corpWindow.py.
const LAYOUTS_DIR = path.join(__dirname, "client", "layouts");
// Layouts of the HUD (page "command") ride in the login module, not in the Corp chunk (P5b):
// readLayouts() is the Corp chunk's set and leaves them out; readCommandLayouts() is theirs.
const COMMAND_PAGE = "command";
function readLayouts(wantCommand = false) {
  const layouts = {};
  let names = [];
  try {
    names = fs.readdirSync(LAYOUTS_DIR).sort();
  } catch (error) {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = fs.readFileSync(path.join(LAYOUTS_DIR, name), "utf8");
      if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(raw)) continue;
      const layout = JSON.parse(raw);
      if (!layout || typeof layout.page !== "string" || typeof layout.tab !== "string" || !Array.isArray(layout.blocks)) {
        continue;
      }
      if ((layout.page === COMMAND_PAGE) !== wantCommand) continue;
      layouts[`${layout.page}.${layout.tab}`] = layout;
    } catch (error) {
      continue;
    }
  }
  return layouts;
}
function readLayoutsSource() {
  const text = JSON.stringify(readLayouts());
  if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) return "LU_UI_LAYOUTS_JSON = '{}'";
  return `LU_UI_LAYOUTS_JSON = ${JSON.stringify(text)}`;
}
function readCommandLayoutsSource() {
  const text = JSON.stringify(readLayouts(true));
  if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) return "LU_UI_COMMAND_LAYOUTS_JSON = '{}'";
  return `LU_UI_COMMAND_LAYOUTS_JSON = ${JSON.stringify(text)}`;
}

// LU Corp UI v2 (owner order 10, 22 Nov 2026; parked 24 Nov, luCorpUi/mode.js): with
// luCorpUiMode at "ours", v2's stand-in replaces the Corp page chunk, so the Corp button and
// /lucommand corp open that window; any other value sends the LU Corp chunk unchanged
// (tests/luCorpUiSeam.test.js).
const LU_CORP_UI_STAND_IN = path.join(__dirname, "..", "luCorpUi", "client", "luCommandCorpStandIn.py");

// The mode the client sees: sent on the module's first line, so corpLoader.py knows whether to
// install the one LuCorp Neocom button (LU Corp UI v2's own module installs it in "ours"). A
// missing stand-in falls back to the LU Corp page and its button, so the module line and the
// chunk always agree.
function clientMode(mode = readMode(config)) {
  return mode === "ours" && !fs.existsSync(LU_CORP_UI_STAND_IN) ? "tokeiito" : mode;
}

// The theme and layout lines and the files joined, with comment and blank lines emptied so the
// login payload fits its cap (clientPythonSource); line numbers stay the same.
function commandEnabled() {
  return config.luCommandWindowEnabled !== false;
}
function corpOpsEnabled() {
  return config.luCorpOpsEnabled !== false;
}

function readClientSource(mode = readMode(config)) {
  const sources = [`LU_CORP_WINDOW_MODE = ${JSON.stringify(clientMode(mode))}`,
    readCommandLayoutsSource()].concat(
    CLIENT_SOURCES.map((file) => fs.readFileSync(file, "utf8")));
  const joined = sources.join("\n");
  return stripPython(commandEnabled() ? joined : withoutCommand(joined));
}

// luCommandWindowEnabled off (the public build): the login module is sent without LU Command's Neocom button,
// star-map keys, map attach and open. The edits only REMOVE code (a flag line plus guards would push the module over its
// P5b growth allowance, which the base already nearly uses), and the module is byte-identical to before when Command
// is on. Each anchor is pinned by tests/luHideCommandOps.test.js; a missing one leaves that piece in (the server
// still refuses the Command requests).
const COMMAND_OFF_EDITS = Object.freeze([
  ["    owner.neocom = install_neocom_button(owner.open_command)\n", "    owner.neocom = None\n"],
  ["    owner.star_map = install_star_map()\n", "    owner.star_map = None\n"],
  ["        def open_command(self):\n            if not self.usable():\n", "        def open_command(self):\n            if True:\n"],
  ["        def watch(self):\n            while self.active:\n", "        def watch(self):\n            while False:\n"],
]);
function withoutCommand(text) {
  let out = text;
  for (const [from, to] of COMMAND_OFF_EDITS) out = out.includes(from) ? out.replace(from, () => to) : out;
  return out;
}

// The page chunk text, read on every request so an edited theme, layout or page reaches the
// next Corp window open.
function readClientPageText(page, mode) {
  const definition = CLIENT_PAGE_SOURCES[String(page)];
  if (!definition) throw new Error("unknown client page");
  if (clientMode(mode) === "ours") return stripPython(fs.readFileSync(LU_CORP_UI_STAND_IN, "utf8"));
  const sources = [];
  if (definition.theme) sources.push(readThemeSource());
  if (definition.layouts) sources.push(readLayoutsSource());
  // LU_COMMAND_ENABLED and LU_CORP_OPS_ENABLED: the Corp window hides "Open LU Command" and the Operations tab
  // (the chunk is not under the login module's size allowance).
  sources.push(`LU_COMMAND_ENABLED = ${commandEnabled() ? "True" : "False"}`);
  sources.push(`LU_CORP_OPS_ENABLED = ${corpOpsEnabled() ? "True" : "False"}`);
  for (const name of definition.files) sources.push(fs.readFileSync(path.join(__dirname, "client", name), "utf8"));
  const text = stripPython(sources.join("\n"));
  if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) throw new Error("client page source is not ASCII");
  return text;
}

// page + mode -> the deflated module text the client evals and the sha it caches against. Kept
// while the text is unchanged: an unchanged chunk is encoded once, not on every open.
const pageEncoded = new Map();
function readClientPageSource(page, mode = readMode(config)) {
  const key = `${clientMode(mode)}|${String(page)}`;
  const text = readClientPageText(page, mode);
  const cached = pageEncoded.get(key);
  if (cached && cached.text === text) return cached;
  const entry = Object.freeze({
    page: String(page),
    version: VERSION,
    sha: crypto.createHash("sha256").update(text).digest("hex"),
    text,
    source64: zlib.deflateSync(Buffer.from(text, "utf8"), { level: 9 }).toString("base64"),
  });
  pageEncoded.set(key, entry);
  return entry;
}

module.exports = {
  CLIENT_PAGE_SOURCES,
  CLIENT_SOURCES,
  LAYOUTS_DIR,
  THEME_FILE,
  clientMode,
  COMMAND_OFF_EDITS,
  commandEnabled,
  corpOpsEnabled,
  readClientPageSource,
  readClientSource,
  readCommandLayoutsSource,
  readLayouts,
  readLayoutsSource,
  readThemeSource,
  serviceName: "luCommand",
  // The module always loads: LU Corp rides inside it. luCommandWindowEnabled only hides LU Command (client buttons,
  // server refusals in luCommandService); luCorpOpsEnabled hides Operations.
  enabled: true,
  exec(runtimeContext) {
    const delivery = getDefaultClientLoginDelivery({ log });
    const service = createDefaultLuCommandService(delivery, { readClientPage: readClientPageSource });
    runtimeContext.serviceManager.register(service);
    delivery.register({
      id: MODULE_ID,
      serviceName: SERVICE_NAME,
      version: VERSION,
      // Read at each login, so an edited window reaches the next client to log in.
      readSource: readClientSource,
    });
    setActiveService(service);
    log.info(`[LuCommand] v${VERSION} window delivered at login; open it with /lucommand`);
  },
};
