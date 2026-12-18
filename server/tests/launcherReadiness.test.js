"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

test("launcher accepts a completed fleet population below its budget", {
  skip: process.platform !== "win32" && "Windows launcher",
}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-readiness-"));
  const telemetryPath = path.join(root, "_local/runtime-performance/latest.json");
  fs.mkdirSync(path.dirname(telemetryPath), { recursive: true });
  fs.writeFileSync(path.join(root, "evejs.config.x-eve.json"), JSON.stringify({
    livingUniverseEnabled: true,
    livingUniversePopulationSize: 5000,
    livingEconomyEnabled: true,
    xEveEnabled: true,
  }, null, 2));
  const snapshot = {
    process: { pid: process.pid },
    livingUniverse: {
      enabled: true, actorCount: 4777, flightCount: 1422,
      economy: { enabled: true, stockCache: { ready: true }, lastPulseError: null },
    },
    xEve: { enabled: true, started: true },
  };
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith("EVEJS_")));
  function check(expected, reason) {
    fs.writeFileSync(telemetryPath, JSON.stringify(snapshot));
    const result = spawnSync("powershell", ["-NoProfile", "-File",
      path.join(__dirname, "../../tools/ServerStack/TestLivingUniverseReady.ps1"),
      "-RepoRoot", root], { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, expected, `${reason}: ${result.stderr}`);
  }
  try {
    check(0, "4,777 planned pilots need no filler to reach the 5,000 budget");
    snapshot.livingUniverse.actorCount = 0;
    check(1, "empty population is not ready");
    snapshot.livingUniverse.actorCount = 4777;
    snapshot.livingUniverse.flightCount = 0;
    check(1, "population without flights is not ready");
    snapshot.livingUniverse.flightCount = 1422;
    snapshot.livingUniverse.economy.stockCache.ready = false;
    check(0, "a warming stock cache must not hold the client back");
    snapshot.livingUniverse.economy.stockCache.ready = true;
    snapshot.livingUniverse.economy.lastPulseError = "market daemon unreachable";
    check(1, "a failing economy pulse is not ready");
    snapshot.livingUniverse.economy.lastPulseError = null;
    snapshot.xEve.started = false;
    check(1, "X-Eve must start");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
