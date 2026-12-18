"use strict";

require("./helpers/testEnv")();

// 92-SIZE: the Corp window loads through corpLoader.py, not at login. The first Corp open (the
// LU Command link path open_corp_window, which OnLuCommandOpenCorp and the window's Corp button
// call) fetches the page chunk from the luCommand service and draws the window; the second open
// reuses the loaded page code, and a later handle in the same module builds without a fetch (a
// character switch is a fresh module namespace and fetches once); two clicks before the first
// fetch returns fetch once and draw one view; a failed or stale fetch
// says one plain line, opens no window and is retried later; and in LU Corp UI v2 mode no second
// LuCorp Neocom button is installed (v2's own module owns it). Drives the shipped client files
// against stand-in client modules; no client and no server are started.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const src = path.join(__dirname, "..", "src");
const luCommand = require(path.join(src, "_secondary", "luCommand", "server"));
const { VERSION } = require(path.join(src, "_secondary", "luCommand", "luCommandService"));

const CLIENT = path.join(src, "_secondary", "luCommand", "client");
const HELPER = path.join(__dirname, "helpers", "playerCorp", "corp_lazy_open.py");

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();
const skip = python ? false : "python3 is not installed";

function run(scenario) {
  const mode = scenario === "ours" ? "ours" : "tokeiito";
  // The exact chunk the service serves for this mode, as the client receives it.
  const chunk = luCommand.readClientPageSource("corp", mode).text;
  const child = spawnSync(python, ["-I", HELPER], {
    input: JSON.stringify({ scenario, client_dir: CLIENT, chunk, version: VERSION }),
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(child.status, 0, (child.stdout || "") + (child.stderr || ""));
  return JSON.parse(child.stdout.trim().split("\n").pop());
}

test("the first Corp open fetches the page chunk once and draws the window", { skip }, () => {
  const result = run("ok");
  assert.deepEqual(result.problems, [], "no exception escaped the loader");
  assert.equal(result.first.fetches, 1, "one fetch on the first open");
  assert.equal(result.first.window, true, "the Corp window opened");
  assert.equal(result.first.drawn, true, "the window drew its nav and pages");
  assert.equal(result.first.controller, true, "the page chunk built the controller");
  assert.deepEqual(result.first.said, [], "no message on a healthy open");
});

test("the Neocom button is installed at login, unchanged (LuCorp, LuCorpConsole)", { skip }, () => {
  const result = run("ok");
  assert.deepEqual(result.buttons.map((button) => button.id), ["LuCorp"]);
  assert.equal(result.buttons[0].label, "LU Corp");
  assert.equal(result.buttons[0].windowID, "LuCorpConsole");
});

test("two Corp clicks before the first fetch returns fetch once and draw one window view", { skip }, () => {
  const result = run("double-open");
  assert.deepEqual(result.problems, [], "no exception escaped the loader");
  assert.equal(result.first.fetches, 1, "the second click did not start a second fetch");
  assert.equal(result.first.controller, true, "the page chunk built the one controller");
  assert.equal(result.first.views, 1, "the window holds one CorpView");
  assert.equal(result.first.window, true, "the Corp window opened");
  assert.equal(result.first.drawn, true, "the window drew its nav and pages");
  assert.deepEqual(result.first.said, [], "no message on a healthy open");
});

test("the second open reuses the chunk, and a later handle in the same module builds without a fetch", { skip }, () => {
  const result = run("ok");
  assert.equal(result.second.fetches, 1, "the second open did not fetch");
  assert.equal(result.second.drawn, true, "the second open drew the window");
  assert.equal(result.after_character.fetches, 1, "a later handle in the same module reused the loaded page code");
  assert.equal(result.after_character.controller, true, "the later handle built its own controller");
  assert.equal(result.after_character.drawn, true, "the later handle drew the window");
});

for (const scenario of ["throws", "refuse", "wrong-version"]) {
  test(`a ${scenario} fetch says one plain line and opens no window, and a later open retries`, { skip }, () => {
    const result = run(scenario);
    assert.deepEqual(result.problems, [], "no exception escaped the loader");
    assert.equal(result.first.fetches, 1, "the open tried the fetch");
    assert.equal(result.first.window, false, "no window opened");
    assert.equal(result.first.controller, false, "no controller was built");
    assert.equal(result.first.said.length, 1, "one plain line");
    assert.match(result.first.said[0], /LU Corp could not load: /);
    assert.equal(result.second.said.length, 2, "the retry that fails again says its line too, never silence");
    assert.equal(result.second.fetches, 2, "a later open tries again");
  });
}

test("mode ours: the stand-in chunk opens LU Corp UI v2 and installs no second LuCorp button", { skip }, () => {
  const result = run("ours");
  assert.deepEqual(result.problems, []);
  assert.equal(result.first.fetches, 1, "the stand-in chunk is fetched on the first open too");
  assert.equal(result.first.opened_v2, 1, "LU Corp UI v2's controller opened");
  assert.equal(result.buttons.length, 0, "v2's own module owns the one LuCorp button");
});
