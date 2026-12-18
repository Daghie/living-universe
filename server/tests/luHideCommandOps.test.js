"use strict";

require("./helpers/testEnv")();

// Public 1.0 build (owner decision 18 Dec 2026): LU Command is hidden and corp Operations are off, LU Corp works either way.
//   luCommandWindowEnabled (default now false): Neocom button, star-map keys and "Open LU Command" are not sent/drawn; the
//     Command-only requests (GetState, GetSystem, GetGrid, Hire, Order, ShipOrder) and /lucommand are refused in plain words;
//     /lucommand corp and every Corp request still work.
//   luCorpOpsEnabled (new, default false): no Operations tab; create/schedule/call/reinforce/join/move are refused; a
//     running op still settles and recalls with the same totals; a scheduled op that comes due goes back to draft.
//   tools/lu-update/set-corp-ops-on.py flips the key for the owner install and refuses a missing one.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const src = path.join(__dirname, "..", "src");
const config = require(path.join(src, "config"));
const luCommand = require(path.join(src, "_secondary", "luCommand", "server"));
const BaseService = require(path.join(src, "services", "baseService"));
const { createLuCommandService, openForSession, setActiveService } = require(path.join(src, "_secondary", "luCommand", "luCommandService"));
const { OP_ERRORS } = require(path.join(src, "_secondary", "playerCorporations", "playerCorpOpsCommand"));
const { CORP_ID, MINUTE, SYSTEM_ID, buildOps, finish, startFleetOp } = require("./helpers/playerCorp/opsHarness");

function withConfig(values, body) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = Object.prototype.hasOwnProperty.call(config, key) ? [config[key]] : null;
    config[key] = value;
  }
  try {
    return body();
  } finally {
    for (const [key, old] of Object.entries(saved)) {
      if (old) config[key] = old[0];
      else delete config[key];
    }
  }
}

function definition(key) {
  const defs = config.getConfigDefinitions();
  return defs.find((entry) => entry.key === key);
}

// ---- settings -------------------------------------------------------------------------------------------------

test("H1: both switches ship OFF in the schema, with their words and env vars", () => {
  const command = definition("luCommandWindowEnabled");
  const ops = definition("luCorpOpsEnabled");
  assert.equal(command.defaultValue, false);
  assert.equal(ops.defaultValue, false);
  assert.equal(ops.envVar, "EVEJS_LU_CORP_OPS_ENABLED");
  assert.match([].concat(command.description).join(" "), /LU Corp is not affected/);
  assert.match([].concat(ops.description).join(" "), /still finishes/);
  assert.equal(config.luCommandWindowEnabled, false, "the resolved config carries the default");
  assert.equal(config.luCorpOpsEnabled, false);
});

// ---- the login module -------------------------------------------------------------------------------------------

const WINDOW_PY = path.join(src, "_secondary", "luCommand", "client", "window.py");

test("H2: the module always loads; the login module drops LU Command's pieces when OFF and is byte-identical when ON", () => {
  assert.equal(luCommand.enabled, true, "LU Corp rides in this module: it stays loaded with Command off");
  const read = (values) => withConfig(values, () => luCommand.readClientSource());
  const on = read({ luCommandWindowEnabled: true });
  const off = read({ luCommandWindowEnabled: false });
  assert.match(on, /owner\.neocom = install_neocom_button\(owner\.open_command\)/);
  assert.match(on, /owner\.star_map = install_star_map\(\)/);
  assert.match(off, /^ *owner\.neocom = None$/m);
  assert.match(off, /^ *owner\.star_map = None$/m);
  assert.doesNotMatch(off, /owner\.neocom = install_neocom_button/);
  assert.doesNotMatch(off, /owner\.star_map = install_star_map\(\)/);
  assert.match(off, /def watch\(self\):\n\s+while False:/);
  assert.match(off, /def open_command\(self\):\n\s+if True:/);
  assert.doesNotMatch(on, /while False:/);
  // The Corp loader and its Neocom button are in the module either way.
  for (const text of [on, off]) {
    assert.match(text, /make_lazy_corp_window/);
    assert.match(text, /owner\.corp\.install_neocom\(\)/);
  }
  assert.ok(off.length < on.length, "OFF only removes code (the P5b growth allowance is not touched)");
});

test("H2b: every Command-off edit anchors exactly once in window.py (a moved line goes red, it cannot silently stay in)", () => {
  const raw = fs.readFileSync(WINDOW_PY, "ascii");
  assert.equal(luCommand.COMMAND_OFF_EDITS.length, 4);
  for (const [from] of luCommand.COMMAND_OFF_EDITS) {
    assert.equal(raw.split(from).length - 1, 1, `anchor: ${JSON.stringify(from)}`);
  }
});

test("H2c: the Corp page chunk carries both switches for the Corp window", () => {
  const chunk = (values) => withConfig(values, () => luCommand.readClientPageSource("corp").text);
  const off = chunk({ luCommandWindowEnabled: false, luCorpOpsEnabled: false });
  assert.match(off, /^LU_COMMAND_ENABLED = False$/m);
  assert.match(off, /^LU_CORP_OPS_ENABLED = False$/m);
  const on = chunk({ luCommandWindowEnabled: true, luCorpOpsEnabled: true });
  assert.match(on, /^LU_COMMAND_ENABLED = True$/m);
  assert.match(on, /^LU_CORP_OPS_ENABLED = True$/m);
});

// ---- the service ------------------------------------------------------------------------------------------------

function stubService(cfg) {
  const notifications = [];
  const hits = [];
  const service = createLuCommandService({
    BaseService,
    worldData: { getSolarSystemByID: () => null, getStargatesForSystem: () => [], getAsteroidBeltsForSystem: () => [],
      getAsteroidBeltByID: () => null, getStationByID: () => null, getStationsForSystem: () => [] },
    command: { executeIndustrialHirelingCommand: (_session, text) => { hits.push(text); return { success: true, message: `ran ${text}` }; } },
    contracts: { listForCharacter: () => ({ success: true, data: { contracts: [] } }) },
    crewCatalog: { listIndustrialMiningCrewPackages: () => [], resolveIndustrialMiningCrewPackage: (id) => (id === "venture_crew" ? { crewTypeID: id } : null) },
    navigation: { describeNavigationProgress: () => ({ inTransit: false, remainingJumps: 0, remainingMs: 0 }) },
    gates: { isEnabled: () => true },
    getConfig: () => cfg,
    structureLocation: { isDockedSession: () => false, getDockedLocationID: () => 0 },
    grid: { summarize: () => null, snapshot: () => ({ live: false, entities: [] }), beltState: () => ({ remaining: null, rocks: null }), orderContext: () => null },
    corp: { getService: () => ({}), opErrors: OP_ERRORS, getOps: () => null },
    delivery: { acknowledge: (_id, request) => (request.token === "t" ? { success: true, token: "t", version: "v" } : { success: false }) },
    now: () => 1000,
  });
  const session = { characterID: 140000001, solarsystemid2: 1, sendNotification: (...args) => notifications.push(args) };
  const call = (method, payload) => JSON.parse(service[`Handle_${method}`](payload === undefined ? [] : [JSON.stringify(payload)], session));
  return { service, session, call, hits, notifications };
}

const COMMAND_ONLY = [["GetState"], ["GetSystem", { systemID: 1 }], ["GetGrid", { serial: 1 }], ["Hire", { crewTypeID: "venture_crew" }],
  ["Order", { serial: 1, order: "mine" }], ["ShipOrder", { serial: 1, ships: [], order: "stop" }]];

test("H3: with Command OFF every Command-only request is refused in plain words and nothing runs", () => {
  const { call, hits } = stubService({ luCommandWindowEnabled: false });
  for (const [method, payload] of COMMAND_ONLY) {
    const reply = call(method, payload);
    assert.equal(reply.success, false, method);
    assert.match(reply.message, /LU Command is turned off in this build/, method);
  }
  assert.deepEqual(hits, [], "no hireling command was issued");
});

test("H4: with Command ON the same requests reach their handlers (not the refusal)", () => {
  const { call, hits } = stubService({ luCommandWindowEnabled: true });
  for (const [method, payload] of COMMAND_ONLY) {
    const reply = call(method, payload);
    assert.doesNotMatch(String(reply.message || ""), /turned off in this build/, method);
  }
  assert.equal(call("GetState").success, true);
  assert.equal(call("Hire", { crewTypeID: "venture_crew" }).success, true);
  assert.ok(hits.includes("hire crew venture_crew"), "the hire reached its command");
});

test("H5: /lucommand is refused with Command OFF but /lucommand corp still opens LU Corp; ON opens the view", () => {
  const off = stubService({ luCommandWindowEnabled: false });
  off.call("ClientReady", { token: "t", version: "v", stage: "installed" });
  setActiveService(off.service);
  try {
    const view = openForSession(off.session, "");
    assert.equal(view.success, false);
    assert.match(view.message, /turned off in this build/);
    assert.equal(openForSession(off.session, "view").success, false);
    const corp = openForSession(off.session, "corp");
    assert.equal(corp.success, true, corp.message);
    assert.equal(off.notifications.length, 1, "the Corp window was told to open");
    const on = stubService({ luCommandWindowEnabled: true });
    on.call("ClientReady", { token: "t", version: "v", stage: "installed" });
    setActiveService(on.service);
    assert.equal(openForSession(on.session, "").success, true);
  } finally {
    setActiveService(null);
  }
});

test("H6: with Command OFF every request that is not Command-only still reaches its handler (LU Corp's whole RPC surface, GetCorp, CorpCall...)", async () => {
  const { service, session } = stubService({ luCommandWindowEnabled: false });
  const proto = Object.getPrototypeOf(service);
  const names = Object.getOwnPropertyNames(proto).filter((name) => name.startsWith("Handle_") && !COMMAND_ONLY.some(([method]) => `Handle_${method}` === name));
  assert.ok(names.includes("Handle_CorpCall") && names.includes("Handle_GetCorp") && names.includes("Handle_CreateOp"), "the sweep covers the Corp handlers");
  assert.ok(names.length >= 25, `swept ${names.length} handlers`);
  for (const name of names) {
    let out;
    try { out = await service[name]([JSON.stringify({})], session); } catch (error) { out = String(error && error.message); }
    assert.doesNotMatch(String(out), /turned off in this build/, `${name} must not be refused as Command-only`);
  }
});

// ---- operations -------------------------------------------------------------------------------------------------

const fleet = { type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 };

test("H7: with Operations OFF create/schedule/call/reinforce/join/move are refused with words; asking again changes nothing", () => {
  let on = true;
  const h = buildOps({ opsEnabled: () => on });
  const created = h.ops.create({ ...h.base, ...fleet });
  assert.equal(created.success, true);
  const opID = created.data.op.opID;
  const running = startFleetOp(h);
  on = false;
  const refusals = {
    create: h.ops.create({ ...h.base, ...fleet }),
    schedule: h.ops.scheduleOp({ ...h.base, opID, atMs: h.clock.nowMs + 60 * MINUTE }),
    call: h.ops.callOp({ ...h.base, opID }),
    reinforce: h.ops.reinforce({ ...h.base, opID: running }),
    join: h.ops.joinSquad({ ...h.base, opID: running, squadID: "x", characterIDs: [90000010] }),
    move: h.ops.moveOp({ ...h.base, opID: running, systemID: SYSTEM_ID }),
  };
  for (const [name, result] of Object.entries(refusals)) {
    assert.equal(result.success, false, name);
    assert.equal(result.errorMsg, "PLAYER_CORP_OPS_OFF", name);
  }
  assert.match(OP_ERRORS.PLAYER_CORP_OPS_OFF, /Operations are turned off/);
  assert.equal(h.ops.getOp(CORP_ID, opID).status, "draft", "the refused call left the draft alone");
  assert.equal(h.ops.getOp(CORP_ID, running).status, "running", "the running op was not touched by the refusals");
  on = true;
  assert.notEqual(h.ops.callOp({ ...h.base, opID }).errorMsg, "PLAYER_CORP_OPS_OFF", "ON again: the call is no longer refused as off");
});

test("H8: a running op settles and recalls with Operations OFF, with the same totals as with them ON", () => {
  const settle = (flip) => {
    let on = true;
    const h = buildOps({ opsEnabled: () => on });
    const opID = startFleetOp(h);
    if (flip) on = false;
    const recalled = h.ops.recall({ ...h.base, opID });
    assert.equal(recalled.success, true, `recall: ${recalled.errorMsg}`);
    const done = finish(h, opID);
    assert.ok(done && done.data && done.data.report, "the op closed with a report");
    return { report: done.data.report, members: done.data.report.members };
  };
  const control = settle(false);
  const off = settle(true);
  assert.deepEqual(off.report, control.report, "report (ore, ISK, members) equals the one with Operations ON");
  assert.ok(off.report.status === undefined || off.report.status !== "running", "the op is closed");
});

test("H9: a scheduled op that comes due with Operations OFF goes back to draft with a line; it is not started", () => {
  let on = true;
  const h = buildOps({ opsEnabled: () => on });
  const created = h.ops.create({ ...h.base, ...fleet });
  const opID = created.data.op.opID;
  const atMs = h.clock.nowMs + 60 * MINUTE;
  assert.equal(h.ops.scheduleOp({ ...h.base, opID, atMs }).success, true);
  assert.equal(h.ops.getOp(CORP_ID, opID).status, "scheduled");
  on = false;
  h.clock.nowMs = atMs + MINUTE;
  h.ops.processDue(h.clock.nowMs);
  const op = h.ops.getOp(CORP_ID, opID);
  assert.equal(op.status, "draft");
  assert.equal(op.scheduledForMs, null);
  assert.match(JSON.stringify(op.events), /Operations are turned off/);
  assert.equal(Object.keys(op.attendees || {}).length, 0, "nobody was pulled");
  on = true;
  h.clock.nowMs += MINUTE;
  h.ops.processDue(h.clock.nowMs);
  assert.equal(h.ops.getOp(CORP_ID, opID).status, "draft", "turning Operations on again does not start it");
});

test("H10: without an opsEnabled dep createOps keeps working (no switch = on)", () => {
  const h = buildOps();
  assert.equal(h.ops.create({ ...h.base, ...fleet }).success, true);
});

// ---- the Corp window client -------------------------------------------------------------------------------------

const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_hide_probe.py");
const python = (() => {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
})();
const skip = python ? false : "python3 is not installed";
function probe(command, ops) {
  const run = spawnSync(python, ["-I", PROBE, "--command", command, "--ops", ops], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout);
}

test("H11: LU Corp draws every page with BOTH switches OFF; no Operations tab, no Open LU Command", { skip }, () => {
  const out = probe("off", "off");
  assert.deepEqual(out.problems, []);
  assert.ok(!out.navKeys.includes("operations"));
  assert.ok(out.navKeys.includes("overview") && out.navKeys.includes("queue") && out.navKeys.includes("programs"), "the other tabs stay");
  assert.equal(out.pageAfterGoOperations, "overview", "a link to the Operations page lands on Overview");
  assert.doesNotMatch(out.overview, /Open LU Command/);
  assert.doesNotMatch(out.overview, /"Operations"/);
  for (const [page, [landed, drew]] of Object.entries(out.pages)) {
    assert.equal(landed, page);
    assert.equal(drew, true, page);
  }
});

test("H12: both ON shows the Operations tab and Open LU Command; each switch hides only its own piece", { skip }, () => {
  const both = probe("on", "on");
  assert.ok(both.navKeys.includes("operations"));
  assert.equal(both.pageAfterGoOperations, "operations");
  assert.match(both.overview, /Open LU Command/);
  const opsOnly = probe("off", "on");
  assert.ok(opsOnly.navKeys.includes("operations"));
  assert.doesNotMatch(opsOnly.overview, /Open LU Command/);
  const commandOnly = probe("on", "off");
  assert.ok(!commandOnly.navKeys.includes("operations"));
  assert.match(commandOnly.overview, /Open LU Command/);
});

test("H13: the Command-off login module is still valid Python (the client itself is not run)", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "hide-py-"));
  try {
    const file = path.join(dir, "luCommandOff.py");
    fs.writeFileSync(file, withConfig({ luCommandWindowEnabled: false }, () => luCommand.readClientSource()));
    const check = spawnSync(python || "python3", ["-I", "-c", "import sys; compile(open(sys.argv[1]).read(), 'x', 'exec')", file], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the install flip -------------------------------------------------------------------------------------------

const SCRIPT = path.join(ROOT, "tools", "lu-update", "set-corp-ops-on.py");
const KEY = "luCorpOpsEnabled";
function install(files) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "hide-flip-"));
  fs.mkdirSync(path.join(dir, "config"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const run = (dir) => spawnSync("python3", ["-I", SCRIPT, dir], { encoding: "utf8" });
const XEVE = `{\n  "luCorpUi": {\n    "a": 1,\n    "${KEY}": false,\n    "b": [1, 2]\n  }\n}\n`;

test("H14: the flip sets only luCorpOpsEnabled to true, backup kept, a second run leaves it alone", () => {
  const dir = install({ "config/xeve.json": XEVE });
  try {
    const res = run(dir);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(fs.readFileSync(path.join(dir, "config", "xeve.json"), "utf8"), XEVE.replace(`"${KEY}": false`, `"${KEY}": true`));
    const backups = fs.readdirSync(path.join(dir, "config")).filter((n) => n.includes(".pre-corp-ops-"));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, "config", backups[0]), "utf8"), XEVE);
    assert.match(run(dir).stdout, /already true/);
    assert.equal(fs.readdirSync(path.join(dir, "config")).filter((n) => n.includes(".pre-corp-ops-")).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H15: the flip refuses a missing key and a profile pinning it false, leaving the file untouched", () => {
  const body = `{\n  "luCorpUi": { "a": 1 }\n}\n`;
  const missing = install({ "config/xeve.json": body });
  const pinned = install({ "config/xeve.json": XEVE, "evejs.config.x-eve.json": JSON.stringify({ [KEY]: false }) });
  try {
    const r1 = run(missing);
    assert.equal(r1.status, 2); assert.match(r1.stdout, /REFUSED/);
    assert.equal(fs.readFileSync(path.join(missing, "config", "xeve.json"), "utf8"), body);
    const r2 = run(pinned);
    assert.equal(r2.status, 2); assert.match(r2.stdout, /pins/);
    assert.equal(fs.readFileSync(path.join(pinned, "config", "xeve.json"), "utf8"), XEVE);
  } finally {
    fs.rmSync(missing, { recursive: true, force: true });
    fs.rmSync(pinned, { recursive: true, force: true });
  }
});

// ---- the production wiring of the Operations switch (F2) ---------------------------------------------------------

test("H16: the real wiring hands createOps the luCorpOpsEnabled switch (a stub that is always on goes red)", () => {
  const wiring = fs.readFileSync(path.join(src, "_secondary", "playerCorporations", "wiring.js"), "utf8");
  const calls = wiring.match(/ops = createOps\(\{[\s\S]*?\n  \}\);/);
  assert.ok(calls, "found the createOps call");
  assert.match(calls[0], /opsEnabled: \(\) => require\("\.\.\/\.\.\/config"\)\.luCorpOpsEnabled !== false,/);
  // And the function it wires is the one the refusals read: off in config -> create refused, on -> not refused.
  const { createOps } = require(path.join(src, "_secondary", "playerCorporations", "playerCorpOps"));
  assert.equal(typeof createOps, "function");
  for (const [value, refused] of [[false, true], [true, false]]) {
    const result = withConfig({ luCorpOpsEnabled: value }, () => {
      const h = buildOps({ opsEnabled: () => require(path.join(src, "config")).luCorpOpsEnabled !== false });
      return h.ops.create({ ...h.base, ...fleet });
    });
    assert.equal(result.errorMsg === "PLAYER_CORP_OPS_OFF", refused, `luCorpOpsEnabled=${value}`);
  }
});

// ---- the flip before the first start (F1) -----------------------------------------------------------------------

const runAdd = (dir, ...flags) => spawnSync("python3", ["-I", SCRIPT, dir, ...flags], { encoding: "utf8" });

test("H17: --add-missing ADDS the key (true) before the first start; default mode still refuses a missing key", () => {
  const body = `{\n  "luCorpUi": {\n    "luCorpUiMode": "tokeiito"\n  },\n  "x": 1\n}\n`;
  const dir = install({ "config/xeve.json": body });
  const bare = install({ "config/xeve.json": `{\n  "x": 1\n}\n` });
  const empty = install({ "config/xeve.json": `{\n  "luCorpUi": {}\n}\n` });
  try {
    assert.equal(runAdd(dir).status, 2, "default mode refuses a missing key");
    assert.equal(fs.readFileSync(path.join(dir, "config", "xeve.json"), "utf8"), body);
    const res = runAdd(dir, "--add-missing");
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const after = JSON.parse(fs.readFileSync(path.join(dir, "config", "xeve.json"), "utf8"));
    assert.deepEqual(after, { luCorpUi: { luCorpOpsEnabled: true, luCorpUiMode: "tokeiito" }, x: 1 }, "only the key was added, in its section");
    const again = runAdd(dir, "--add-missing");
    assert.equal(again.status, 0);
    assert.match(again.stdout, /already true/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "config", "xeve.json"), "utf8")), after, "idempotent");
    assert.equal(runAdd(bare, "--add-missing").status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(bare, "config", "xeve.json"), "utf8")), { x: 1, luCorpUi: { luCorpOpsEnabled: true } }, "a missing section is created");
    assert.equal(runAdd(empty, "--add-missing").status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(empty, "config", "xeve.json"), "utf8")), { luCorpUi: { luCorpOpsEnabled: true } });
    // The key sits where the server's boot-fill looks for it, so it is not added a second time (false) on the first start.
    const def = definition(KEY);
    assert.deepEqual(def.configPath, ["luCorpUi", KEY]);
  } finally {
    for (const d of [dir, bare, empty]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("H18: --add-missing on a key that is present flips false -> true like the default mode, and a pinned profile still refuses", () => {
  const dir = install({ "config/xeve.json": XEVE });
  const pinned = install({ "config/xeve.json": `{\n  "x": 1\n}\n`, "evejs.config.x-eve.json": JSON.stringify({ [KEY]: false }) });
  try {
    assert.equal(runAdd(dir, "--add-missing").status, 0);
    assert.equal(fs.readFileSync(path.join(dir, "config", "xeve.json"), "utf8"), XEVE.replace(`"${KEY}": false`, `"${KEY}": true`));
    const r = runAdd(pinned, "--add-missing");
    assert.equal(r.status, 2); assert.match(r.stdout, /pins/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(pinned, { recursive: true, force: true });
  }
});
