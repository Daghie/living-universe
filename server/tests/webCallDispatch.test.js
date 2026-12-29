"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { compileFunction } = require("node:vm");
const { isBuiltin } = require("node:module");

const directory = path.join(__dirname, "../src/_secondary/express");
const noop = () => {};
function methods(...names) {
  return Object.fromEntries(names.map(name => [name, noop]));
}

// Execute the real gateway dispatch methods with inert world dependencies.
// No listener, database, character, or simulation is created by these tests.
// `flushResult` is what the save answers; `ownCommands` collects the gateway's own command handlers.
function fixture({ flushResult, ownCommands } = {}) {
  const sessions = [];
  const dispatched = [];
  const lookups = [];
  const registry = new Map();
  const flushes = [];
  const stubs = {
    gameStore: { read: noop, flushTablesSync: tables => { flushes.push(tables); return flushResult; } },
    logger: methods("debug", "info", "warn", "error"),
    sessionRegistry: { register: session => sessions.push(session), unregister: noop },
    skillQueueRuntime: methods("getQueueSnapshot", "normalizeQueueInput", "saveQueue"),
    skillTrainingMath: methods("getSkillPointsForLevel", "normalizeSkillRank", "getNowFileTime"),
    planetRuntimeStore: { restartExtractorsForCharacter: () => ({ colonyCount: 1, restartedCount: 1 }) },
    onlineStatusRuntime: methods("isCharacterOnline"),
    characterControlRuntime: methods("getCharacterControlSnapshot", "claimBrowserControl", "renewBrowserControl", "releaseBrowserControl"),
    characterCommandRuntime: {
      AUTHORIZATION_POLICIES: {},
      createCharacterCommandRuntime: ({ commandDefinitions }) => {
        ownCommands.push(commandDefinitions);
        return methods("getStateVersion", "submitCommand", "shutdown");
      },
    },
    characterEventRuntime: {
      createCharacterEventRuntime: () => methods("subscribe", "hasRetainedCommandID", "getDiagnostics", "shutdown"),
    },
    marketDaemonClient: { marketDaemonClient: methods("startupCheck", "call") },
    callResponseControl: { isDeferredCallResponse: () => false },
    // EveJS 261126.2: the gateway builds OnMultiEvent payloads for browser notifications.
    godmaMultiEvent: methods("buildOnMultiEventPayloadFromPairs"),
    webChatGatewayService: methods("syncPresence"),
    sessionEventStream: {}, chatRuntime: methods("on", "off"),
    // EveJS 261018.1: a browser session's notify() tells the tales of the system it moved to.
    taleSessionNotices: methods("sendTaleDataAfterSessionChange"),
    companionDiag: { ENABLED: false, instrumentCall: (_name, _backlog, run) => run() },
    channelRules: { getLocalChatRoomNameForSession: () => "" },
    config: {}, accountStore: {}, accountRoleProfiles: {}, identityAllocator: {},
    sessionDisconnect: methods("disconnectCharacterSession"),
    // b23 L3: the idle-session sweep timer is named in the stall ledger; the stub runs it as is.
    mainThreadBlockLedger: { wrapTimer: (_name, run) => run },
  };
  function isolatedRequire(name) {
    // `clone` joins the list for the same reason as the other two: it is a leaf
    // utility with no requires of its own, so it brings no world in, and a
    // stubbed clone would make these tests assert against a fake one. 0.12.9
    // moved cloneValue into common/, which is how the gateway came to need it.
    // Resolved against the gateway's directory, not this test's: the other two
    // arrive already absolute from path.join(__dirname, ...), this one does not.
    if (isBuiltin(name)) return require(name);
    if (["clone", "webCallAuthorization", "webCallPolicies"].includes(path.basename(name))) {
      return require(path.isAbsolute(name) ? name : path.resolve(directory, name));
    }
    // EveJS 261223.2: LU's "saved or refused" check of the two web commands is its own small file. It runs for real,
    // with this same require, so that only its logger is a stand-in.
    if (path.basename(name) === "webSaveFence") return load("webSaveFence.js");
    const stub = stubs[path.basename(name)];
    if (!stub) throw new Error(`Unexpected world dependency: ${name}`);
    return stub;
  }
  function load(file) {
    const module = { exports: {} };
    compileFunction(fs.readFileSync(path.join(directory, file), "utf8"),
      ["require", "module", "__dirname"], { filename: file })(isolatedRequire, module, directory);
    return module.exports;
  }
  const service = {
    callMethod(method, args, session, kwargs) {
      dispatched.push({ method, args, session, kwargs });
      if (method === "SelectCharacterID") {
        Object.assign(session, { characterID: args[0], charid: args[0], fleetid: 50, shipid: 40, corporationID: 30 });
      }
      if (method === "MachoBindObject" || method === "GetInventory") {
        return { type: "substruct", value: { type: "substream", value: ["N=1:2", 0] } };
      }
      return "ok";
    },
  };
  const runtime = load("evejsWebGatewayRuntime.js").createEvejsWebGatewayRuntime({
    serviceManager: {
      lookup(name) { lookups.push(name); return name.startsWith("N=") ? registry.get(name) : service; },
      registerBoundObject: (oid, instance) => registry.set(oid, instance),
      unregisterBoundObject: oid => registry.delete(oid),
    },
    // Without its own pair the gateway builds the default ones, with the two command handlers.
    ...(ownCommands ? {} : {
      characterCommandRuntime: methods("getStateVersion", "submitCommand", "shutdown"),
      characterEventRuntime: methods("subscribe", "hasRetainedCommandID", "getDiagnostics", "shutdown"),
    }),
    sessionEventRuntime: methods("publish", "dropStream", "shutdown", "hasSubscribers"),
  });
  return { runtime, sessions, dispatched, lookups, flushes };
}

test("all four real dispatch paths enforce policy before handler lookup or execution", async t => {
  const f = fixture();
  t.after(() => f.runtime.shutdown());
  const account = { userid: 10 };
  const selection = await f.runtime.selectCharacter({ session: account, args: [20] });
  const request = { session: account, bridgeSessionID: selection.bridgeSessionID };
  assert.equal(f.dispatched.length, 1);
  const before = f.lookups.length;
  await assert.rejects(f.runtime.callServiceMethod({ ...request, service: "charUnboundMgr", method: "SelectCharacterID", args: [21] }), { code: "CALL_NOT_ALLOWED" });
  await assert.rejects(f.runtime.selectCharacter({ session: account, args: {} }), { code: "CALL_INVALID" });
  await assert.rejects(f.runtime.callServiceMethod({ session: { userid: 10, characterID: 20 }, service: "account", method: "GetCashBalance" }), { code: "CALL_NOT_ALLOWED" });
  await assert.rejects(f.runtime.bindBoundObject({ ...request, service: "fleetObjectHandler", method: "MachoBindObject", args: [[999]] }), { code: "CALL_NOT_ALLOWED" });
  await assert.rejects(f.runtime.bindBoundObject({ ...request, service: "invbroker", method: "MachoBindObject", args: [null, ["DestroyItem", []]] }), { code: "CALL_NOT_ALLOWED" });
  await assert.rejects(f.runtime.callServiceMethod({ ...request, service: "account", method: "GiveCash" }), { code: "CALL_CONFIRMATION_REQUIRED" });
  assert.equal(f.lookups.length, before);
  assert.equal(f.dispatched.length, 1);

  await f.runtime.callServiceMethod({ ...request, service: "account", method: "GiveCash", confirm: true });
  const handle = await f.runtime.bindBoundObject({ ...request, service: "fleetObjectHandler", method: "MachoBindObject" });
  const bound = { ...request, service: "fleetObjectHandler", boundHandle: handle.boundHandle };
  await f.runtime.callBoundMethod({ ...bound, method: "GetMotd" });
  assert.equal(f.dispatched.at(-1).session.currentBoundObjectID, null);
  const boundBefore = f.lookups.length;
  await assert.rejects(f.runtime.callBoundMethod({ ...bound, method: "DisbandFleet" }), { code: "CALL_CONFIRMATION_REQUIRED" });
  await assert.rejects(f.runtime.callBoundMethod({ ...bound, method: "GetMotd", session: { userid: 11 } }), { code: "SESSION_NOT_FOUND" });
  await assert.rejects(f.runtime.callBoundMethod({ ...bound, method: "GetMotd", service: "invbroker" }), { code: "BOUND_HANDLE_NOT_FOUND" });
  const other = await f.runtime.selectCharacter({ session: account, args: [21] });
  await assert.rejects(f.runtime.callBoundMethod({ ...bound, bridgeSessionID: other.bridgeSessionID, method: "GetMotd" }), { code: "BOUND_HANDLE_NOT_FOUND" });
  f.sessions[0].fleetid = 51;
  await assert.rejects(f.runtime.callBoundMethod({ ...bound, method: "GetMotd" }), { code: "CALL_NOT_ALLOWED" });
  assert.equal(f.lookups.length, boundBefore + 1); // Only the second selection looked up a service.
});

test("HTTP routes forward confirmation and preserve the typed refusal without listening", async t => {
  const f = fixture();
  t.after(() => f.runtime.shutdown());
  const routes = new Map();
  const { mountEvejsWebGateway: mountGateway } = require(path.join(directory, "evejsWebGateway"));
  mountGateway({ get: noop, all: noop, use: noop, post: (route, handler) => routes.set(route, handler) }, { gatewayRuntime: f.runtime });
  async function post(route, body) {
    const response = { status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
    await routes.get(`/_evejs-web/v1${route}`)({ body, headers: {
      "x-evejs-web-token": process.env.EVEJS_WEB_GATEWAY_TOKEN || "",
    }, socket: { remoteAddress: "127.0.0.1" } }, response);
    return response;
  }
  const selected = await post("/session/select", { session: { userid: 10 }, args: [20] });
  assert.equal(selected.code, 200);
  const request = { session: { userid: 10 }, bridgeSessionID: selected.body.bridgeSessionID };
  const refused = await post("/call", { ...request, service: "account", method: "GiveCash" });
  assert.equal(refused.code, 403);
  assert.equal(refused.body.error, "CALL_CONFIRMATION_REQUIRED");
  assert.equal((await post("/call", { ...request, service: "account", method: "GiveCash", confirm: true })).code, 200);
  const bind = { ...request, service: "invbroker", method: "MachoBindObject", args: [null, ["TrashItems", []]] };
  assert.equal((await post("/bound/bind", bind)).code, 403);
  const handle = await post("/bound/bind", { ...bind, confirm: true });
  assert.equal(handle.code, 200);
  const bound = { ...request, service: "invbroker", boundHandle: handle.body.boundHandle, method: "TrashItems" };
  assert.equal((await post("/bound/call", bound)).code, 403);
  assert.equal((await post("/bound/call", { ...bound, confirm: true })).code, 200);
});

test("the two web commands that save answer only when their tables are on disk", t => {
  const commands = [
    ["offline.skill_queue.save", { entries: [], activate: true }, ["skillQueues", "skills", "characters"], /skill queue durable flush failed/],
    ["offline.pi.extractors.restart", { planetID: 1 }, ["planetRuntimeState"], /PI extractor restart durable flush failed/],
  ];
  for (const flushResult of [{ success: true }, { success: false }, undefined]) {
    const ownCommands = [];
    const f = fixture({ flushResult, ownCommands });
    t.after(() => f.runtime.shutdown());
    assert.equal(ownCommands.length, 1);
    assert.deepEqual(Object.keys(ownCommands[0]), commands.map(([name]) => name), "a new saving command needs its line here");
    for (const [name, payload, tables, refusal] of commands) {
      const run = () => ownCommands[0][name].handler({ characterID: 20, payload });
      if (flushResult?.success) assert.ok(run(), name);
      else assert.throws(run, refusal);
      assert.deepEqual(f.flushes.pop(), tables, name);
    }
    assert.equal(f.flushes.length, 0, "one save per command");
  }
});
