"use strict";

require("./helpers/testEnv")();

// Item 20: an exception in the LU Command / LU Corp python client used to vanish (the EVE client
// writes no Python log and the window just did nothing). Now every entry point logs the full
// traceback + window + step + time through the luCommand LogClientError call into lu-client.log,
// shows 'LU Command error - see lu-client.log', and leaves no stale state: the next open works.
// Python rows drive the shipped client files against stand-in client modules (no client started).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const src = path.join(__dirname, "..", "src");
const luCommand = require(path.join(src, "_secondary", "luCommand", "server"));
const { VERSION, createLuCommandService } = require(path.join(src, "_secondary", "luCommand", "luCommandService"));
const BaseService = require(path.join(src, "services", "baseService"));

const CLIENT = path.join(src, "_secondary", "luCommand", "client");
const HELPER = path.join(__dirname, "helpers", "playerCorp", "corp_lazy_open.py");
const ERROR_LINE = "LU Command error - see lu-client.log";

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
  const chunk = luCommand.readClientPageSource("corp", "tokeiito").text;
  const child = spawnSync(python, ["-I", HELPER], {
    input: JSON.stringify({ scenario, client_dir: CLIENT, chunk, version: VERSION }),
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(child.status, 0, (child.stdout || "") + (child.stderr || ""));
  return JSON.parse(child.stdout.trim().split("\n").pop());
}

test("a Corp open that raises is logged with its traceback, shown, and the next open works", { skip }, () => {
  const result = run("open-throws");
  assert.deepEqual(result.problems, [], "no exception escaped the client");
  const [fail1, fail2, recovered] = result.steps;
  assert.equal(fail1.logged, 1, "the first failed open sent one log record");
  assert.deepEqual(fail1.screen, [ERROR_LINE], "the error line was shown");
  const record = result.logged[0];
  assert.equal(record.window, "LU Corp");
  assert.equal(record.where, "open");
  assert.match(record.text, /Traceback/);
  assert.match(record.text, /injected open failure/);
  assert.equal(fail1.window, false, "no half-open window is left behind");
  assert.equal(fail2.logged, 2, "the same failure on a second press is answered again, not swallowed");
  assert.equal(fail2.screen.length, 2);
  assert.equal(recovered.logged, 2, "the healthy open logs nothing");
  assert.equal(recovered.window, true, "the next open opens the window");
  assert.equal(recovered.drawn, true, "and draws it");
});

test("a Corp draw that raises is logged, and the window shows the error line (render probe)", { skip }, () => {
  const result = run("draw-throws");
  assert.deepEqual(result.problems, []);
  const [healthy, page, recovered, nav, recovered2] = result.steps;
  assert.equal(healthy.logged, 0, "a healthy open logs nothing");
  assert.deepEqual(healthy.screen, []);
  assert.equal(page.logged, 1, "the page draw failure was logged");
  assert.equal(page.line_drawn, true, "the window draws the error line instead of staying blank");
  assert.match(page.screen[0], /lu-client\.log/);
  assert.equal(recovered.drawn, true, "the next good refresh draws the page again");
  assert.equal(recovered.line_drawn, false);
  assert.equal(nav.logged, 2, "a failure in the shared render is logged too");
  assert.equal(nav.line_drawn, true, "and the window shows the error line");
  assert.equal(recovered2.line_drawn, false);
  assert.ok(result.logged.every((record) => record.window === "LU Corp" && /Traceback/.test(record.text)));
  assert.match(result.logged[0].where, /draw/);
  assert.match(result.logged[0].text, /injected draw failure/);
});

test("a failed chunk fetch is logged with its traceback", { skip }, () => {
  const result = run("throws");
  assert.deepEqual(result.problems, []);
  assert.equal(result.error_logs.length, 3, "the first open, the retry and a later handle were each logged");
  assert.equal(result.error_logs[0].window, "LU Corp");
  assert.match(result.error_logs[0].text, /the server is down/);
  assert.deepEqual(result.error_screen, [ERROR_LINE, ERROR_LINE, ERROR_LINE]);
});

test("the LU Command open path, refresh, star-map attach and Corp entry go through the error log", () => {
  const window = fs.readFileSync(path.join(CLIENT, "window.py"), "utf8");
  assert.match(window, /lu_error_sink\(remote, say_on_screen\)/, "install() wires the sink to the server call");
  for (const needle of [
    /def OnLuCommandOpen\(self, \*args\):\n\s+lu_run\('LU Command', 'open', self\.open_command\)/,
    /OnLuCommandOpenView = OnLuCommandOpen\n/,
    /lu_report_error\('LU Command', 'refresh'\)/,
    /lu_report_error\('LU Command', 'attach'\)/,
    /lu_report_error\('LU Command', 'star map', False\)/,
  ]) assert.match(window, needle);
});

test("open_command drops a stale layer instead of failing on it for good", () => {
  const window = fs.readFileSync(path.join(CLIENT, "window.py"), "utf8");
  const body = window.slice(window.indexOf("def open_command(self):"), window.indexOf("def OnSessionChanged(self"));
  assert.match(body, /except Exception as error:[\s\S]*self\.layer, stale = None, self\.layer/);
  assert.match(body, /open_star_map\(/, "after dropping the layer the same press takes the fresh open");
});

// ---- server: LogClientError -> lu-client.log

function serviceWith(extra = {}) {
  return createLuCommandService({
    BaseService,
    worldData: {},
    command: {},
    contracts: { listForCharacter: () => ({ success: true, data: { contracts: [] } }) },
    crewCatalog: {},
    navigation: {},
    gates: { isEnabled: () => true },
    getConfig: () => ({}),
    structureLocation: { isDockedSession: () => false, getDockedLocationID: () => 0 },
    grid: {},
    delivery: { acknowledge: () => ({ success: true }) },
    now: extra.now || (() => 1_700_000_000_000),
    clientLog: extra.clientLog,
  });
}
const session = { characterID: 140000001 };
const call = (service, payload, who = session) =>
  JSON.parse(service.Handle_LogClientError([JSON.stringify(payload)], who));

test("LogClientError writes one line with character, window, step and the traceback", () => {
  const lines = [];
  const service = serviceWith({ clientLog: (line) => lines.push(line) });
  const reply = call(service, {
    window: "LU Corp", where: "open",
    text: "Traceback (most recent call last):\n  File \"x\", line 1\nRuntimeError: boom",
  });
  assert.equal(reply.success, true);
  assert.equal(reply.logged, true);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /char=140000001 window="LU Corp" where="open"\n/);
  assert.match(lines[0], /RuntimeError: boom/);
  assert.match(lines[0], /^\[2023-11-14T/);
});

test("LogClientError refuses unknown fields and a missing character, and bounds line size and rate", () => {
  const lines = [];
  const service = serviceWith({ clientLog: (line) => lines.push(line) });
  assert.equal(call(service, { window: "a", surprise: 1 }).success, false);
  assert.equal(call(service, { window: "a" }, {}).success, false);
  assert.equal(lines.length, 0, "refused calls write nothing");
  call(service, { window: "a", where: "b", text: "x".repeat(3500) });
  assert.ok(lines[0].length < 3400, "one line is bounded");
  for (let i = 0; i < 40; i += 1) call(service, { window: "a", where: "b", text: "again" });
  assert.equal(lines.length, 20, "20 lines a minute per character, the rest dropped");
});

test("the default log is lu-client.log under the data root's logs folder", () => {
  const source = fs.readFileSync(path.join(src, "_secondary", "luCommand", "luCommandService.js"), "utf8");
  assert.match(source, /resolveDataRootPath\("logs", "lu-client\.log"\)/);
  assert.match(source, /rotatingLog\.append\(logPath, line\)/);
});

test("CMD-23: the per-character error windows are bounded; the oldest goes first", () => {
  const lines = [];
  const service = serviceWith({ clientLog: (line) => lines.push(line) });
  const send = (characterID) => call(service, { window: "a", where: "b", text: "again" }, { characterID }).logged;
  for (let i = 0; i < 21; i += 1) send(1);
  assert.equal(send(1), false, "over the per-minute limit");
  for (let i = 2; i <= 512; i += 1) send(i);
  assert.equal(send(1), false, "512 characters are all still tracked");
  send(513);
  assert.equal(send(1), true, "the 513th pushed out the oldest window");
});
