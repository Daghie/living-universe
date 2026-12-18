"use strict";
require("./helpers/isolatedGameStore");

// The real login payload: the stock handshake signedFunc (staff accounts also get the stock
// Server Health window, about 43 KB) wrapped by every LU client module the server registers.
// On 261115.2 a staff login went over the 256 KiB cap and LU Command (with LU Corp) was left
// out: "[ClientDelivery] luCommand not sent: payload would exceed 262144 bytes". This composes
// it for a player and a staff account and fails if any module is left out or the payload
// goes over the cap, or over its 240 KiB budget (b27: the next module would have no room).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const src = path.join(__dirname, "..", "src");
const {
  DEFAULT_MAX_MARSHALED_BYTES,
  LOGIN_BUDGET_BYTES,
  createClientLoginDelivery,
  readEnvelope,
} = require(path.join(src, "_secondary", "clientDelivery", "clientLoginDelivery"));
const config = require(path.join(src, "config"));
const handshake = require(path.join(src, "network", "tcp", "handshake"));
const { encodePacket } = require(path.join(src, "network", "tcp", "utils", "marshal"));
const BaseService = require(path.join(src, "services", "baseService"));
const { ROLEMASK_VIEW } = require(path.join(src, "services", "account", "accountRoleProfiles"));
const { stripPython } = require(path.join(src, "_secondary", "clientDelivery", "clientPythonSource"));
const { CORP_WINDOW_FILE } = require(path.join(src, "_secondary", "playerCorporations", "luCommandBridge"));
const { createLuCommandService } = require(path.join(src, "_secondary", "luCommand", "luCommandService"));
const luCommand = require(path.join(src, "_secondary", "luCommand", "server"));

// Every LU module that registers with the login delivery, read as its server.js registers it.
function luModules() {
  const luCommand = require(path.join(src, "_secondary", "luCommand", "server"));
  const service = require(path.join(src, "_secondary", "luCommand", "luCommandService"));
  const missions = require(path.join(src, "_secondary", "luMissionsClient", "service"));
  const corpUi = require(path.join(src, "_secondary", "luCorpUi", "server"));
  const corpUiService = require(path.join(src, "_secondary", "luCorpUi", "service"));
  // In the loader's order (directories sorted), which is the order they wrap the login.
  return [
    { id: service.MODULE_ID, serviceName: service.SERVICE_NAME, version: service.VERSION, readSource: luCommand.readClientSource },
    // LU Corp UI v2 with its window on (luCorpUiMode ours), its biggest login; tokeiito sends one line.
    { id: corpUiService.MODULE_ID, serviceName: corpUiService.SERVICE_NAME, version: corpUiService.VERSION,
      readSource: () => corpUi.readClientSource("ours") },
    { id: missions.MODULE_ID, serviceName: missions.SERVICE_NAME, version: missions.VERSION, timing: missions.TIMING,
      readSource: missions.readClientSource },
  ];
}

// The real login for a role, composed with every LU module under a given cap.
function composeLogin(t, role, options = {}) {
  const previous = config.serverHealthWindowEnabled;
  config.serverHealthWindowEnabled = true;
  t.after(() => { config.serverHealthWindowEnabled = previous; });
  const warnings = [];
  const infos = [];
  const delivery = createClientLoginDelivery({ ...options, log: { info: (line) => infos.push(line), warn: (line) => warnings.push(line) } });
  const modules = (options.modules || luModules()).map((definition) => delivery.register(definition));
  const stock = handshake._testing.buildTidiSignedFunc(1, { accountRole: role });
  const composed = delivery.compose(stock);
  const expression = readEnvelope(composed);
  const modeOf = (id) => {
    const at = expression.indexOf(`<lu-${id}-login>`);
    if (at < 0) return "not sent";
    return expression.slice(at, at + 200).includes("'_lu_source64': ''}") ? "fetched" : "inline";
  };
  return { delivery, modules, stock, composed, expression, warnings, infos, modeOf };
}

test("every module that registers with the login delivery is covered here", () => {
  const users = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, name.name);
      if (name.isDirectory()) walk(file);
      else if (name.name.endsWith(".js") && /getDefaultClientLoginDelivery\(/.test(fs.readFileSync(file, "utf8"))) users.push(path.relative(src, file));
    }
  };
  walk(path.join(src, "_secondary"));
  assert.deepEqual(users.filter((file) => !file.endsWith("clientLoginDelivery.js")).sort(),
    [path.join("_secondary", "luCommand", "server.js"), path.join("_secondary", "luCorpUi", "server.js"),
      path.join("_secondary", "luMissionsClient", "server.js")],
    "add a new client module to luModules() above");
});

for (const [label, role] of [["player", 0n], ["staff", ROLEMASK_VIEW]]) {
  test(`a ${label} login carries every LU client module within the cap (Server Health window on)`, (t) => {
    const previous = config.serverHealthWindowEnabled;
    config.serverHealthWindowEnabled = true;
    t.after(() => { config.serverHealthWindowEnabled = previous; });
    const warnings = [];
    const delivery = createClientLoginDelivery({ log: { info() {}, warn: (line) => warnings.push(line) } });
    const modules = luModules();
    for (const definition of modules) delivery.register(definition);
    const stock = handshake._testing.buildTidiSignedFunc(1, { accountRole: role });
    const stockExpression = readEnvelope(stock);
    assert.equal(stockExpression.includes("SERVER_HEALTH_WINDOW:OK"), label === "staff", "the stock health window goes to staff only");
    const composed = delivery.compose(stock);
    t.diagnostic(`${label}: stock ${stock.length} B, composed ${composed.length} B, cap ${DEFAULT_MAX_MARSHALED_BYTES}`);
    assert.deepEqual(warnings, [], "no module left out");
    assert.ok(composed.length <= DEFAULT_MAX_MARSHALED_BYTES, `composed ${composed.length} bytes`);
    const expression = readEnvelope(composed);
    assert.ok(expression.endsWith(`(${stockExpression})${")".repeat(modules.length - 1)}`), "the stock expression (and its health window) still runs");
    for (const { id } of modules) assert.ok(expression.includes(`<lu-${id}-login>`), `${id} is in the payload`);
  });
}

for (const [label, role] of [["player", 0n], ["staff", ROLEMASK_VIEW]]) {
  test(`a ${label} login stays within its ${LOGIN_BUDGET_BYTES}-byte budget (Server Health window on)`, (t) => {
    const login = composeLogin(t, role);
    t.diagnostic(`${label}: ${login.composed.length} B of a ${LOGIN_BUDGET_BYTES} B budget, cap ${DEFAULT_MAX_MARSHALED_BYTES}; ` +
      login.modules.map(({ id }) => `${id} ${login.modeOf(id)}`).join(", "));
    assert.ok(login.composed.length <= LOGIN_BUDGET_BYTES,
      `WARN: the ${label} login is ${login.composed.length} bytes, over its ${LOGIN_BUDGET_BYTES}-byte budget`);
    assert.deepEqual(login.warnings, []);
  });
}

// #522 was a staff login losing LU Command at the cap. A player login near the cap falls back the
// same way: a module that no longer fits inline goes as its bootstrap and fetches its source after
// login, and is never left out while its bootstrap fits.
// b28: LU Command is now fetched at any size, so this run lifts the inline threshold to reach the cap fallback.
test("a full player login: a module that no longer fits inline is fetched after login, never left out", (t) => {
  // LU Command's own source is over 230 KB as sent, so every module inline needs more than the
  // 256 KiB production cap; the baseline lifts both limits, and the scenarios below lower the
  // cap to force first the last module, then LU Command, out.
  const noLimit = { inlineLimitBytes: 4 * 1024 * 1024, maxMarshaledBytes: 4 * 1024 * 1024 };
  const inline = composeLogin(t, 0n, noLimit);
  for (const { id } of inline.modules) assert.equal(inline.modeOf(id), "inline", `${id} goes inline with no threshold`);
  // 100 bytes short: the per-process token changes the deflated bootstrap by a few bytes.
  for (const [cap, fetched] of [
    [inline.composed.length - 100, ["luMissionsClient"]],
    [composeLogin(t, 0n, { ...noLimit, modules: [luModules()[0]] }).composed.length - 100, ["luCommand"]],
  ]) {
    const login = composeLogin(t, 0n, { ...noLimit, maxMarshaledBytes: cap, budgetBytes: cap });
    assert.ok(login.composed.length <= cap, `composed ${login.composed.length} bytes, cap ${cap}`);
    assert.deepEqual(login.warnings, [], `no module left out under a ${cap}-byte cap`);
    for (const entry of login.modules) {
      const expected = fetched.includes(entry.id) ? "fetched" : "inline";
      assert.equal(login.modeOf(entry.id), expected, `${entry.id} under a ${cap}-byte cap`);
      if (expected !== "fetched") continue;
      assert.match(login.infos.join("\n"), new RegExp(`${entry.id} source fetched after login`));
      const reply = login.delivery.acknowledge(entry.id, { token: entry.token, version: entry.version, stage: "source" });
      const definition = luModules().find(({ id }) => id === entry.id);
      assert.equal(zlib.inflateSync(Buffer.from(reply.source64, "base64")).toString("utf8"), definition.readSource());
    }
    assert.ok(login.expression.endsWith(`(${readEnvelope(login.stock)})${")".repeat(login.modules.length - 1)}`), "the stock expression still runs");
  }
});

// b28: a module whose deflated source is over the inline threshold goes as its bootstrap and fetches its
// source after login, for every role (the path staff already used since #523), so the player login no
// longer sits 17 KB under the 240 KiB budget. Delivery code only; the module source is untouched.
test("a player login: LU Command (over the inline threshold) is fetched after login, the small module stays inline", (t) => {
  const login = composeLogin(t, 0n);
  t.diagnostic(`player: ${login.composed.length} B; ${login.modules.map(({ id }) => `${id} ${login.modeOf(id)}`).join(", ")}`);
  assert.equal(login.modeOf("luCommand"), "fetched", "LU Command rides as bootstrap only");
  assert.equal(login.modeOf("luMissionsClient"), "inline");
  assert.ok(login.composed.length < 64 * 1024, `player package ${login.composed.length} B is well under the budget`);
  assert.deepEqual(login.warnings, [], "no module left out, no budget WARN");
  assert.match(login.infos.join("\n"), /luCommand source fetched after login/);
  // The login contains only the bootstrap. Check the registered source on the path that
  // carries it, and the Corp page chunk the window fetches on its first open.
  const entry = login.modules.find(({ id }) => id === "luCommand");
  const service = createLuCommandService({ BaseService, delivery: login.delivery,
    readClientPage: luCommand.readClientPageSource });
  const raw = service.Handle_ClientReady([JSON.stringify({ token: entry.token, version: entry.version, stage: "source" })],
    { characterID: 90000001 });
  const reply = JSON.parse(raw);
  assert.equal(reply.success, true);
  const definition = luModules().find(({ id }) => id === "luCommand");
  const fetched = zlib.inflateSync(Buffer.from(reply.source64, "base64")).toString("utf8");
  assert.equal(fetched, definition.readSource());
  assert.equal(fetched.includes("def make_corp_window("), false, "the Corp window left the login module");
  const chunkRaw = service.Handle_GetClientPage([JSON.stringify({ page: "corp", version: entry.version })],
    { characterID: 90000001 });
  const chunkReply = JSON.parse(chunkRaw);
  assert.equal(chunkReply.success, true, chunkReply.message);
  const chunk = zlib.inflateSync(Buffer.from(chunkReply.source64, "base64")).toString("utf8");
  assert.ok(chunk.endsWith(stripPython(fs.readFileSync(CORP_WINDOW_FILE, "utf8"))), "the stock Corp window rides in the page chunk");
  const frame = encodePacket(raw);
  t.diagnostic(`LU Command source reply: ${frame.length} B framed`);
  assert.ok(login.expression.includes("<lu-luCommand-login>"), "its bootstrap is in the payload");
});

test("the inline threshold is an option: a module under it stays inline, one over it is fetched", (t) => {
  const small = composeLogin(t, 0n, { inlineLimitBytes: 1024 * 1024 });
  assert.equal(small.modeOf("luCommand"), "inline", "a high threshold keeps the old inline behaviour");
  const tiny = composeLogin(t, 0n, { inlineLimitBytes: 1024 });
  assert.equal(tiny.modeOf("luMissionsClient"), "fetched");
  assert.equal(tiny.modeOf("luCommand"), "fetched");
});


// b28 tidy: the big module's source is deflated once per registered entry, not at every login and again at the
// source fetch; a changed source text is encoded afresh. Same bytes either way.
test("a big module's deflated source is reused across logins and the source fetch while its text is unchanged", (t) => {
  let text = "# big module\n" + Array.from({ length: 6000 }, (_, i) => `x${i} = "${(i * 2654435761 % 4294967296).toString(36)}"`).join("\n");
  const original = zlib.deflateSync;
  let heavy = 0;
  t.mock.method(zlib, "deflateSync", (input, opts) => {
    if (Buffer.isBuffer(input) && input.length >= 40_000) heavy += 1;
    return original(input, opts);
  });
  const delivery = createClientLoginDelivery({ log: { info() {}, warn() {} } });
  const entry = delivery.register({ id: "tidyBig", serviceName: "tidyBigService", version: "1", readSource: () => text });
  const stock = handshake._testing.buildTidiSignedFunc(1, { accountRole: 0n });
  delivery.compose(stock); delivery.compose(stock);
  const reply = delivery.acknowledge("tidyBig", { token: entry.token, version: entry.version, stage: "source" });
  assert.equal(reply.success, true);
  assert.equal(heavy, 1, "two logins and one source fetch deflate the module once");
  assert.equal(zlib.inflateSync(Buffer.from(reply.source64, "base64")).toString("utf8"), text);
  text += "\nchanged = 1\n";
  const second = delivery.acknowledge("tidyBig", { token: entry.token, version: entry.version, stage: "source" });
  assert.equal(heavy, 2, "a changed text is encoded again");
  assert.equal(zlib.inflateSync(Buffer.from(second.source64, "base64")).toString("utf8"), text);
});
