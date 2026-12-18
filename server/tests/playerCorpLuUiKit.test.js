"use strict";

require("./helpers/testEnv")();

// P1 of the UI framework (owner request 25 Nov 2026): lu_ui.py is the corp window's widget
// kit and theme.json is its one theme file. The kit's defaults are what the window used before
// either existed, so theme.json must say exactly the same thing; a one-sided edit would change
// colours silently. The merge is tested with a changed accent and one changed tone, so the row
// fails if the file stops reaching the kit, and a broken file must leave the defaults standing.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const UI = path.join(CLIENT, "lu_ui.py");
const THEME = path.join(CLIENT, "theme.json");
const CHECK_SCRIPT = path.join(__dirname, "helpers", "playerCorp", "corp_window_check.py");
const { CLIENT_PAGE_SOURCES, CLIENT_SOURCES } = require(path.join(__dirname, "..", "src", "_secondary", "luCommand", "server"));

const WIDGETS = [
  "tone_hex", "tone_rgba", "career_rgba", "caps", "line_under", "stack", "card", "pin", "actions", "link",
  "chip", "square", "career_tag", "row", "rest_cell", "pair", "kpi", "button", "button_row", "hint_box",
  "empty", "segmented", "switch", "status_pill", "ladder_glyph", "strip", "column_chart", "gauge", "disc",
  "big_ladder",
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

// F1 (RV26): lu_ui.py is a client file but was outside corpWindow.py's Python 2 syntax guard.
// The client compiles every CLIENT_SOURCES file as one module, so each .py gets the same source
// checks: it compiles, it has no Python 3-only syntax, no python 2 scope shadow hides a helper,
// and no heightless widget sits under a CENTER align. The line pins 4 checks per file (the
// 261130.2 base's corp_window_check.py has four SOURCE_CHECKS), so a dropped check fails here too.
test("every client source .py passes the Python 2 source guard, lu_ui.py and the page chunk included", { skip }, () => {
  const files = CLIENT_SOURCES.filter((file) => file.endsWith(".py"))
    .concat(CLIENT_PAGE_SOURCES.corp.files.map((name) => path.join(CLIENT, name)));
  assert.ok(files.includes(UI), "lu_ui.py is one of the client sources");
  assert.ok(files.includes(path.join(CLIENT, "lu_ui_pages.py")), "the page components are guarded too");
  const run = spawnSync(python, ["-I", CHECK_SCRIPT, "--source-only"].concat(files), { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, new RegExp(`^${files.length * 4} checks passed$`, "m"),
    `expected 4 source checks on each of ${files.length} files`);
});

// F2 (RV26): Python 2's json.loads returns unicode where the defaults are byte str, so colored()
// would format a unicode colour and promote the window's non-ASCII byte-str text to unicode
// (UnicodeDecodeError). A str subclass stands in for Python 2's unicode: every string the theme
// yields must come back as plain str, the type of LU_UI_THEME_DEFAULTS' literals.
const TYPE_CHECK = `
import io, json, sys
scope = {'__name__': 'lu_ui_check'}
exec(compile(io.open(sys.argv[1], encoding='ascii').read(), sys.argv[1], 'exec'), scope)
file_text = io.open(sys.argv[2], encoding='ascii').read()

class Text(str):
    pass

def wrap(value):
    if type(value) is str:
        return Text(value)
    if isinstance(value, list):
        return [wrap(item) for item in value]
    if isinstance(value, dict):
        return dict((wrap(key), wrap(item)) for key, item in value.items())
    return value

class Py2Json(object):
    @staticmethod
    def loads(text):
        return wrap(json.loads(text))

def types(value, path):
    found = {}
    if isinstance(value, dict):
        for key in value:
            found.update(types(value[key], path + '.' + str(key)))
    elif isinstance(value, (list, tuple)):
        for index, item in enumerate(value):
            found.update(types(item, path + '[%d]' % index))
    else:
        found[path] = type(value).__name__
    return found

defaults = types(scope['LU_UI_THEME_DEFAULTS'], 'theme')
scope['json'] = Py2Json
loaded = types(scope['lu_ui_theme'](file_text), 'theme')
strings = [path for path, name in defaults.items() if name == 'str']
print(json.dumps({'strings': len(strings),
                  'wrong': sorted(path for path in strings if loaded.get(path) != 'str')}))
`;

test("theme strings keep the byte-str type of the defaults (Python 2 json gives unicode)", { skip }, () => {
  const run = spawnSync(python, ["-I", "-c", TYPE_CHECK, UI, THEME], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const result = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.equal(result.strings, 16, "the row walks every string literal in the defaults");
  assert.deepEqual(result.wrong, [], "a theme string stayed unicode: colored() would promote byte-str text");
});

// Runs lu_ui.py the way the client does: one scope, LU_UI_THEME_JSON set from theme.json.
const CHECK = `
import io, json, sys
scope = {'__name__': 'lu_ui_check'}
exec(compile(io.open(sys.argv[1], encoding='ascii').read(), sys.argv[1], 'exec'), scope)
file_text = io.open(sys.argv[2], encoding='ascii').read()
file_theme = json.loads(file_text)
def plain(value):
    if isinstance(value, tuple):
        return [plain(item) for item in value]
    if isinstance(value, list):
        return [plain(item) for item in value]
    if isinstance(value, dict):
        return dict((key, plain(item)) for key, item in value.items())
    return value
scope['LU_UI_THEME_JSON'] = file_text
shipped = scope['lu_ui_theme']()
changed = scope['lu_ui_theme'](json.dumps({
    'colors': {'accent': '0xff0000ff', 'tones': {'warn': ['0xff000000', [1, 0, 0, 1]]}}}))
print(json.dumps({
    'defaults': plain(scope['LU_UI_THEME_DEFAULTS']),
    'file': file_theme,
    'shipped': plain(shipped),
    'widgets': list(scope['LU_UI_WIDGETS']),
    'changed': plain(changed),
    'broken': scope['lu_ui_theme']('{not json') == scope['lu_ui_theme'](''),
}))
`;

test("theme.json says exactly what the kit's defaults say, and reaches the kit", { skip }, () => {
  const run = spawnSync(python, ["-I", "-c", CHECK, UI, THEME], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const result = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.deepEqual(result.file, result.defaults, "theme.json drifted from LU_UI_THEME_DEFAULTS");
  assert.deepEqual(result.shipped, result.file, "the file sent as LU_UI_THEME_JSON is what the kit reads");
  assert.deepEqual(result.widgets, WIDGETS);
  assert.equal(result.changed.colors.accent, "0xff0000ff", "a changed colour reaches the kit");
  assert.equal(result.changed.colors.text, "0xffdbe5ee", "an unmentioned colour keeps its default");
  assert.equal(result.changed.colors.tones.warn[0], "0xff000000", "a changed tone reaches the kit");
  assert.equal(result.changed.colors.tones.good[0], "0xff7fe0a6", "an unmentioned tone keeps its default");
  assert.equal(result.broken, true, "a broken theme file falls back to the defaults");
});

test("lu_ui.py and theme.json are ASCII (the client bootstrap compiles bytes)", () => {
  for (const file of [UI, THEME]) {
    assert.ok(fs.readFileSync(file).every((byte) => byte < 128), `${path.basename(file)} is not ASCII`);
  }
});
