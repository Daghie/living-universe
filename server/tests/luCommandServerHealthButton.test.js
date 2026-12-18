"use strict";

require("./helpers/testEnv")();

// The stock Server Health window (services/serverHealth) reaches a staff client at login with
// no Neocom button: only /health opens it. LU Command's client adds a staff-only "Server
// Health" Neocom button when the stock module is loaded. This runs LU Command's install()
// against stand-in client modules (helpers/luCommand/neocom_install_check.py) for a staff and
// a player login and checks the buttons it registers.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { readClientSource } = require("../src/_secondary/luCommand/server");

const CHECK = path.join(__dirname, "helpers", "luCommand", "neocom_install_check.py");

// Command ships OFF in the public build; these rows are about the Command client, so they ask for it ON (the OFF row is below).
function withCommand(on, body) {
  const config = require("../src/config");
  const had = Object.prototype.hasOwnProperty.call(config, "luCommandWindowEnabled");
  const old = config.luCommandWindowEnabled;
  config.luCommandWindowEnabled = on;
  try {
    return body();
  } finally {
    if (had) config.luCommandWindowEnabled = old;
    else delete config.luCommandWindowEnabled;
  }
}

function install(t, account, commandOn = true) {
  if (spawnSync("python3", ["--version"]).status !== 0) return t.skip("no python3");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lu-neocom-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, "luCommand.py");
  fs.writeFileSync(source, withCommand(commandOn, () => readClientSource()));
  const run = spawnSync("python3", ["-I", CHECK, source, account], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

test("a staff login with the stock Server Health window gets its Neocom button", (t) => {
  const result = install(t, "staff");
  if (!result) return;
  assert.deepEqual(result.buttons.map((button) => button.id), ["LuCommand", "LuCorp", "EvejsServerHealth"]);
  const health = result.buttons.find((button) => button.id === "EvejsServerHealth");
  assert.equal(health.label, "Server Health");
  assert.ok(health.hasClass, "the button has its click class");
  assert.deepEqual(result.opened, ["overview"], "clicking it opens the stock window");
  assert.equal(result.afterSessionChange, 3, "a session change keeps the buttons");
  assert.deepEqual(result.afterDispose, [], "a later login's dispose removes every button");
  assert.ok(!result.classesAfterDispose.includes("EvejsServerHealth"));
});

test("a player login (no stock Server Health window) gets no Server Health button", (t) => {
  const result = install(t, "player");
  if (!result) return;
  assert.deepEqual(result.buttons.map((button) => button.id), ["LuCommand", "LuCorp"]);
  assert.deepEqual(result.afterDispose, []);
});

test("with LU Command OFF (the public build) no LuCommand button is installed; LU Corp and Server Health still are", (t) => {
  const result = install(t, "staff", false);
  if (!result) return;
  assert.deepEqual(result.buttons.map((button) => button.id), ["LuCorp", "EvejsServerHealth"]);
  assert.deepEqual(result.afterDispose, []);
});
