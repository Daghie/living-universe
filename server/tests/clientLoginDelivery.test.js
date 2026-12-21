"use strict";

// The login delivery that ships client Python at login. These check the envelope
// and the composition only; that the client runs it was checked in a real client
// (docs/CLIENT-UI-DELIVERY.md, "How it was verified").

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const {
  createClientLoginDelivery,
  readEnvelope,
  writeEnvelope,
} = require(path.join(__dirname, "..", "src", "_secondary", "clientDelivery", "clientLoginDelivery"));

const STOCK = 'eval(compile("print 1", "<tidi>", "exec"))';

// Each module's bootstrap, deflated and base64-encoded in the expression.
function decodedSources(expression) {
  return [...expression.matchAll(/decompress\(__import__\('base64'\)\.b64decode\('([A-Za-z0-9+/=]+)'\)\)/g)]
    .map((match) => zlib.inflateSync(Buffer.from(match[1], "base64")).toString("utf8"));
}

test("with no modules the stock login goes out unchanged", () => {
  const delivery = createClientLoginDelivery();
  const stock = writeEnvelope(STOCK);
  assert.equal(delivery.compose(stock), stock);
});

test("a module wraps the stock expression and keeps its value", () => {
  const delivery = createClientLoginDelivery();
  const entry = delivery.register({
    id: "luCommand",
    serviceName: "luCommand",
    version: "1",
    readSource: () => "def install(sm, session, is_ready):\n    return None\n",
  });
  const composed = delivery.compose(writeEnvelope(STOCK));
  const expression = readEnvelope(composed);
  assert.equal(composed.readUInt32LE(1), composed.length - 5);
  assert.ok(expression.startsWith("(lambda _lu_result: ("));
  assert.ok(expression.endsWith(`, _lu_result)[1])(${STOCK})`));
  const [source] = decodedSources(expression);
  assert.match(source, /_lu_service = "luCommand"/);
  assert.match(source, new RegExp(`_lu_token = "${entry.token}"`));
  assert.match(source, /class _LuClientModule/);
  const module64 = expression.match(/'_lu_source64': '([A-Za-z0-9+/=]+)'/)[1];
  assert.match(zlib.inflateSync(Buffer.from(module64, "base64")).toString("utf8"), /def install/);
  assert.match(source, /source = self\.module_source\(\)\s+if source is None:\s+continue/);
  // Inline source wins; the fetch is only for a module sent without it.
  assert.match(source, /if _lu_source64:\s+return _lu_zlib\.decompress\(_lu_base64\.b64decode\(_lu_source64\)\)/);
});

test("the module source travels deflated, so a large module stays well under the cap", () => {
  const delivery = createClientLoginDelivery();
  const module = `def install(sm, session, is_ready):\n${"    x = 'LU Command'\n".repeat(8000)}    return None\n`;
  delivery.register({ id: "luCommand", serviceName: "luCommand", readSource: () => module });
  const composed = delivery.compose(writeEnvelope(STOCK));
  assert.ok(module.length > 150000);
  assert.ok(composed.length < 20000, `composed ${composed.length} bytes`);
});

test("the real LU Command client sources fit under the cap", () => {
  const fs = require("node:fs");
  const warnings = [];
  // Unstripped files, so over the budget (the shipped, stripped size is checked against it in
  // clientLoginDeliveryHandshake.test.js); this asks only that they go.
  const delivery = createClientLoginDelivery({ budgetBytes: 256 * 1024, log: { warn: (line) => warnings.push(line) } });
  const dir = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".py"));
  delivery.register({
    id: "luCommand",
    serviceName: "luCommand",
    readSource: () => files.map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("\n"),
  });
  const expression = readEnvelope(delivery.compose(writeEnvelope(STOCK)));
  assert.deepEqual(warnings, []);
  assert.match(expression, /'_lu_source64': '/);
});

test("the bootstrap travels deflated: each module adds under 5 KB besides its own source", () => {
  const delivery = createClientLoginDelivery();
  delivery.register({ id: "luCommand", serviceName: "luCommand", readSource: () => "" });
  const composed = delivery.compose(writeEnvelope(STOCK));
  assert.ok(composed.length - writeEnvelope(STOCK).length < 5000, `one module added ${composed.length - STOCK.length} bytes`);
  assert.match(decodedSources(readEnvelope(composed))[0], /class _LuClientModule/);
});

test("a login payload over its budget still goes, with one WARN per process", () => {
  const warnings = [];
  const delivery = createClientLoginDelivery({ budgetBytes: 1000, log: { info() {}, warn: (line) => warnings.push(line) } });
  delivery.register({ id: "luCommand", serviceName: "luCommand", readSource: () => "def install(*a):\n    pass\n" });
  const first = readEnvelope(delivery.compose(writeEnvelope(STOCK)));
  delivery.compose(writeEnvelope(STOCK));
  assert.match(first, /<lu-luCommand-login>/, "the module still goes");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /login payload \d+ bytes is over its 1000-byte budget \(cap 262144\)/);
  const quiet = [];
  const under = createClientLoginDelivery({ log: { info() {}, warn: (line) => quiet.push(line) } });
  under.register({ id: "luCommand", serviceName: "luCommand", readSource: () => "def install(*a):\n    pass\n" });
  under.compose(writeEnvelope(STOCK));
  assert.deepEqual(quiet, []);
});

test("a module that cannot be built is left out and the rest still go", () => {
  const warnings = [];
  const delivery = createClientLoginDelivery({ log: { warn: (line) => warnings.push(line) } });
  delivery.register({ id: "broken", serviceName: "broken", readSource: () => { throw new Error("gone"); } });
  delivery.register({ id: "working", serviceName: "working", readSource: () => "def install(*a):\n    pass\n" });
  const expression = readEnvelope(delivery.compose(writeEnvelope(STOCK)));
  const sources = decodedSources(expression);
  assert.equal(sources.length, 1);
  assert.match(sources[0], /_lu_module_id = "working"/);
  assert.match(warnings.join("\n"), /broken not sent: gone/);
});

test("a payload over the limit is not sent", () => {
  // 2000 bytes: under even the deflated bootstrap alone.
  const delivery = createClientLoginDelivery({ maxMarshaledBytes: 2000, log: { warn() {} } });
  // Random text, so deflate cannot shrink it under the limit.
  const noise = crypto.randomBytes(9000).toString("base64");
  delivery.register({ id: "huge", serviceName: "huge", readSource: () => `# ${noise}\n` });
  assert.equal(readEnvelope(delivery.compose(writeEnvelope(STOCK))), STOCK);
});

test("a module too big to go inline goes as its bootstrap only, and the client fetches the source after login", () => {
  const infos = [];
  const warnings = [];
  const delivery = createClientLoginDelivery({ maxMarshaledBytes: 20000,
    log: { info: (line) => infos.push(line), warn: (line) => warnings.push(line) } });
  // Random text, so deflate cannot shrink it under the limit inline.
  const module = `def install(sm, session, is_ready):\n    return None\n# ${crypto.randomBytes(16000).toString("base64")}\n`;
  const entry = delivery.register({ id: "luCommand", serviceName: "luCommand", version: "3", readSource: () => module });
  const composed = delivery.compose(writeEnvelope(STOCK));
  const expression = readEnvelope(composed);
  assert.deepEqual(warnings, []);
  assert.ok(composed.length <= 20000, `composed ${composed.length} bytes`);
  assert.ok(expression.endsWith(`, _lu_result)[1])(${STOCK})`), "the stock expression still runs");
  assert.match(expression, /'_lu_source64': ''/);
  const [source] = decodedSources(expression);
  assert.match(source, /_lu_module_id = "luCommand"/);
  assert.match(source, /self\.request\('source'\)/);
  // A failed fetch: retried within the connect attempts; one line, once, when they are used up (CMD-3).
  assert.match(source, /if not self\.fetch_failed:\s+self\.fetch_failed = True\s+print\('LU_CLIENT:%s:SOURCE_FETCH_FAILED'/);
  assert.match(infos.join("\n"), /luCommand source fetched after login/);
  // The bootstrap's fetch: token and version checked like every other stage.
  const fetched = delivery.acknowledge("luCommand", { token: entry.token, version: "3", stage: "source" });
  assert.equal(fetched.success, true);
  assert.equal(zlib.inflateSync(Buffer.from(fetched.source64, "base64")).toString("utf8"), module);
  assert.equal(delivery.acknowledge("luCommand", { token: "old", version: "3", stage: "source" }).code, "STALE_CLIENT_CODE");
  assert.equal(delivery.acknowledge("luCommand", { token: entry.token, version: "3", stage: "bootstrap" }).source64, undefined);
});

test("login and after-login fetch share compressed module source until its text changes", (t) => {
  const first = "def install(sm, session, is_ready):\n    return 'original'\n";
  const second = first.replace("original", "updated");
  let moduleSource = first;
  const compress = t.mock.method(zlib, "deflateSync");
  const delivery = createClientLoginDelivery({ inlineLimitBytes: 16 });
  const entry = delivery.register({ id: "luCommand", serviceName: "luCommand", version: "4", readSource: () => moduleSource });
  const fetch = () => delivery.acknowledge(entry.id, { token: entry.token, version: entry.version, stage: "source" }).source64;
  const login = () => readEnvelope(delivery.compose(writeEnvelope(STOCK)));

  assert.match(login(), /'_lu_source64': ''/);
  assert.equal(zlib.inflateSync(Buffer.from(fetch(), "base64")).toString("utf8"), first);
  assert.match(login(), /'_lu_source64': ''/);
  moduleSource = second;
  assert.equal(zlib.inflateSync(Buffer.from(fetch(), "base64")).toString("utf8"), second);
  assert.match(login(), /'_lu_source64': ''/);

  const sourceDeflates = compress.mock.calls.map(call => call.arguments[0].toString("utf8"))
    .filter(text => text === first || text === second);
  assert.deepEqual(sourceDeflates, [first, second]);
});

// The bootstrap itself, run under Python 3 with a fake client (helpers/clientDelivery/
// bootstrap_run.py): the fetch path installs once and keeps the source; a failed fetch prints
// one line once, the bootstrap gives up quietly and nothing is raised into the client.
function runBootstrap(t, { inline, replies, characterChanges = [] }) {
  const { spawnSync } = require("node:child_process");
  if (spawnSync("python3", ["--version"]).status !== 0) { t.skip("no python3"); return null; }
  const moduleSource = "class C(object):\n    def dispose(self):\n        pass\ndef install(sm, session, is_ready):\n    print('MODULE_INSTALLED')\n    return C()\n";
  const delivery = createClientLoginDelivery({ maxMarshaledBytes: inline ? undefined : 20000, log: { info() {}, warn() {} } });
  const entry = delivery.register({ id: "luCommand", serviceName: "luCommand", version: "4",
    readSource: () => (inline ? moduleSource : `${moduleSource}# ${crypto.randomBytes(16000).toString("base64")}\n`) });
  const expression = readEnvelope(delivery.compose(writeEnvelope(STOCK)));
  const [bootstrap] = decodedSources(expression);
  const source64 = expression.match(/'_lu_source64': '([A-Za-z0-9+/=]*)'/)[1];
  assert.equal(source64 === "", !inline);
  const ack = (stage) => delivery.acknowledge("luCommand", { token: entry.token, version: "4", stage });
  const answers = { bootstrap: ack("bootstrap"), installed: ack("installed"), source: ack("source"), ...replies };
  for (const [stage, reply] of Object.entries(answers)) {
    if (Array.isArray(reply)) answers[stage] = reply.map((one) => (one === "ok" ? ack(stage) : one));
  }
  const run = spawnSync("python3", [path.join(__dirname, "helpers", "clientDelivery", "bootstrap_run.py"),
    JSON.stringify({ id: "luCommand", bootstrap, source64, replies: answers, characterChanges })], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return { ...JSON.parse(run.stdout.trim().split("\n").pop()), stderr: run.stderr };
}

test("bootstrap: a module sent without its source fetches it once, installs, and keeps it", (t) => {
  const result = runBootstrap(t, { inline: false, characterChanges: [90000002] });
  if (!result) return;
  assert.deepEqual(result.calls, ["bootstrap", "source", "installed", "bootstrap", "installed"]);
  assert.equal(result.lines.filter((line) => line === "MODULE_INSTALLED").length, 2);
  assert.ok(result.lines.includes("LU_CLIENT:luCommand:READY:4"));
  assert.equal(result.ready, true);
});

test("bootstrap: the inline path never asks for the source", (t) => {
  const result = runBootstrap(t, { inline: true });
  if (!result) return;
  assert.deepEqual(result.calls, ["bootstrap", "installed"]);
  assert.equal(result.ready, true);
});

for (const [label, reply, diagnostic] of [
  ["the RPC message", { success: false, message: "STALE_CLIENT_CODE" }, "LU client module readiness refused: STALE_CLIENT_CODE"],
  ["a direct refusal code", { success: false, code: "MODULE_NOT_REGISTERED" }, "LU client module readiness refused: MODULE_NOT_REGISTERED"],
  ["a refusal with no reason", { success: false }, "LU client module readiness refused: no reason supplied"],
  ["a mismatched success reply", { success: true, token: "wrong-token", version: "4" }, "LU client module readiness reply has an unexpected token or version"],
]) {
  test(`bootstrap: readiness diagnostics report ${label}`, (t) => {
    const result = runBootstrap(t, { inline: true, replies: { bootstrap: reply } });
    if (!result) return;
    assert.deepEqual(result.calls, Array(6).fill("bootstrap"));
    assert.deepEqual(result.lines, ["LU_CLIENT:luCommand:NOT_READY"]);
    assert.equal(result.ready, false);
    assert.ok(result.stderr.includes(`RuntimeError: ${diagnostic}`), result.stderr);
    assert.doesNotMatch(result.stderr, /refused: None|wrong-token/);
  });
}

for (const [label, reply] of [["an RPC error", "raise"], ["a refusal", { success: false, code: "STALE_CLIENT_CODE" }],
  ["an empty source", { success: true, token: null, version: "4", source64: "" }]]) {
  test(`bootstrap: a fetch that keeps failing with ${label} is retried (bounded), prints one line once, nothing raised`, (t) => {
    const result = runBootstrap(t, { inline: false, replies: { source: reply }, characterChanges: [90000002] });
    if (!result) return;
    // CMD-3: six connect attempts per character (bootstrap + source each), then give up quietly.
    assert.deepEqual(result.calls, [...Array(6).fill(["bootstrap", "source"]).flat(), ...Array(6).fill(["bootstrap", "source"]).flat()]);
    assert.deepEqual(result.lines, ["LU_CLIENT:luCommand:SOURCE_FETCH_FAILED"]);
    assert.equal(result.ready, false);
  });
}

test("bootstrap: CMD-3 a source fetch that fails once is retried and the module installs for that login", (t) => {
  const result = runBootstrap(t, { inline: false, replies: { source: ["raise", "ok"] } });
  if (!result) return;
  assert.deepEqual(result.calls, ["bootstrap", "source", "bootstrap", "source", "installed"]);
  assert.equal(result.ready, true);
  assert.ok(result.lines.includes("LU_CLIENT:luCommand:READY:4"));
  assert.ok(!result.lines.includes("LU_CLIENT:luCommand:SOURCE_FETCH_FAILED"), "a recovered fetch prints no failure line");
});

test("bootstrap: the whole login expression runs as the client evaluates it (deflated bootstrap, stock value kept)", (t) => {
  const { spawnSync } = require("node:child_process");
  if (spawnSync("python3", ["--version"]).status !== 0) { t.skip("no python3"); return; }
  const delivery = createClientLoginDelivery({ log: { info() {}, warn() {} } });
  const entry = delivery.register({ id: "luCommand", serviceName: "luCommand", version: "5",
    readSource: () => "class C(object):\n    def dispose(self):\n        pass\ndef install(sm, session, is_ready):\n    print('MODULE_INSTALLED')\n    return C()\n" });
  const expression = readEnvelope(delivery.compose(writeEnvelope("'stock value'")));
  const ack = (stage) => delivery.acknowledge("luCommand", { token: entry.token, version: "5", stage });
  const run = spawnSync("python3", [path.join(__dirname, "helpers", "clientDelivery", "bootstrap_run.py"),
    JSON.stringify({ id: "luCommand", expression, replies: { bootstrap: ack("bootstrap"), installed: ack("installed") } })], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.equal(result.result, "stock value");
  assert.deepEqual(result.calls, ["bootstrap", "installed"]);
  assert.deepEqual(result.lines, ["MODULE_INSTALLED", "LU_CLIENT:luCommand:READY:5"]);
});

test("readiness answers only this process's token and version", () => {
  const delivery = createClientLoginDelivery();
  const entry = delivery.register({ id: "luCommand", serviceName: "luCommand", version: "2", readSource: () => "" });
  assert.equal(delivery.acknowledge("luCommand", { token: entry.token, version: "2", stage: "bootstrap" }).success, true);
  assert.equal(delivery.acknowledge("luCommand", { token: "old", version: "2" }).code, "STALE_CLIENT_CODE");
  assert.equal(delivery.acknowledge("luCommand", { token: entry.token, version: "1" }).code, "STALE_CLIENT_CODE");
  assert.equal(delivery.acknowledge("other", { token: entry.token, version: "2" }).code, "MODULE_NOT_REGISTERED");
});

test("an envelope that is not a marshaled string is refused", () => {
  const delivery = createClientLoginDelivery();
  delivery.register({ id: "luCommand", serviceName: "luCommand", readSource: () => "" });
  assert.throws(() => delivery.compose(Buffer.from([0x28, 0, 0, 0, 0])), /envelope/);
});
