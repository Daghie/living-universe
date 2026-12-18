"use strict";

require("./helpers/testEnv")();

// b27 LU missions client module: the client module (run under Python 3 against fake client
// modules, helpers/luMissionsClient/missions_run.py), its readiness service and when it is sent.
// That the real client shows the LU titles is for the client stage of the b27 run.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");

const src = path.join(__dirname, "..", "src");
const BaseService = require(path.join(src, "services", "baseService"));
const config = require(path.join(src, "config"));
const { createClientLoginDelivery } = require(path.join(src, "_secondary", "clientDelivery", "clientLoginDelivery"));
const service = require(path.join(src, "_secondary", "luMissionsClient", "service"));
const server = require(path.join(src, "_secondary", "luMissionsClient", "server"));

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();

test("the module, as shipped (stripped), shows LU missions and restores the client on dispose", { skip: python ? false : "python3 is not installed" }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-missions-client-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "missions.py");
  fs.writeFileSync(file, service.readClientSource());
  const run = spawnSync(python, ["-I", path.join(__dirname, "helpers", "luMissionsClient", "missions_run.py"), file], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").pop()), { ok: true });
});

test("the module source is ASCII (it travels inside an ASCII login expression)", () => {
  assert.ok(/^[\x00-\x7f]*$/.test(fs.readFileSync(service.CLIENT_SOURCE, "utf8")));
});

function registered() {
  const services = [];
  const delivery = createClientLoginDelivery({ log: { info() {}, warn() {} } });
  const entry = service.registerLuMissionsClient({ BaseService, delivery, serviceManager: { register: (svc) => services.push(svc) } });
  return { delivery, entry, svc: services[0], services };
}

test("registers its RPC service and the client module with the faster connect timing", () => {
  const { delivery, entry, svc, services } = registered();
  assert.equal(services.length, 1);
  assert.ok(svc instanceof BaseService);
  assert.equal(svc.name, "luMissionsClient");
  assert.equal(entry.id, "luMissionsClient");
  assert.equal(entry.serviceName, "luMissionsClient");
  assert.equal(entry.timing.connectAttempts * entry.timing.connectRetryMs, 6000);
  assert.ok(delivery.modules.has("luMissionsClient"));
});

test("ClientReady answers the bootstrap with this process's token, and the source after login", () => {
  const { entry, svc } = registered();
  const session = { characterID: 90000001 };
  const call = (request, who = session) => JSON.parse(svc.callMethod("ClientReady", [JSON.stringify(request)], who));
  const ok = call({ token: entry.token, version: entry.version, stage: "bootstrap" });
  assert.equal(ok.success, true);
  assert.equal(ok.token, entry.token);
  const source = call({ token: entry.token, version: entry.version, stage: "source" });
  assert.equal(zlib.inflateSync(Buffer.from(source.source64, "base64")).toString("utf8"), service.readClientSource());
  assert.deepEqual(call({ token: "old", version: entry.version, stage: "source" }), { success: false, message: "STALE_CLIENT_CODE" });
  assert.equal(call({ token: entry.token, version: entry.version, stage: "bootstrap" }, {}).success, false);
  assert.match(call({ token: entry.token, extra: 1 }).message, /Unexpected field: extra/);
  assert.equal(JSON.parse(svc.callMethod("ClientReady", ["x".repeat(2000)], session)).success, false);
});

test("sent when LU missions can be offered: the framework or the sample agents on", (t) => {
  const previous = [config.luMissionsFrameworkEnabled, config.luMissionSampleEnabled];
  t.after(() => { [config.luMissionsFrameworkEnabled, config.luMissionSampleEnabled] = previous; });
  for (const [framework, sample, expected] of [[true, true, true], [true, false, true], [false, true, true], [false, false, false]]) {
    config.luMissionsFrameworkEnabled = framework;
    config.luMissionSampleEnabled = sample;
    assert.equal(server.enabled, expected, `framework ${framework} sample ${sample}`);
  }
});
