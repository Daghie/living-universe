"use strict";

// A guard against accidental calls to played services, not a sandbox for hostile code.
// NODE_OPTIONS carries it into the verifier's Node subprocesses as well.
const net = require("node:net");
const { assertOwned } = require("./isolated-paths");
const root = process.env.EVEJS_VERIFY_ROOT;
if (!root) throw new Error("Isolated verification requires its owned root");
require("./isolated-filesystem");
const cp = require("node:child_process");
const path = require("node:path");
const inherited = Object.fromEntries(["EVEJS_VERIFY_ROOT", "EVEJS_VERIFY_PORTS", "NODE_OPTIONS", "TMP", "TEMP", "TMPDIR", "SQLITE_TMPDIR"].map((key) => [key, process.env[key]]));
inherited.NODE_OPTIONS = `--require ${JSON.stringify(__filename)}`;
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const originalChild = cp[name];
  cp[name] = function (command, args, options, callback) {
    if (path.resolve(command) !== process.execPath || (options && (options.shell || options.detached))) {
      throw new Error("ISOLATED_SERVICE_DENIED: verifiers may spawn only guarded Node children");
    }
    if (!Array.isArray(args)) throw new Error("Isolated Node subprocess requires an explicit argument array");
    if (typeof options === "function") { callback = options; options = {}; }
    return originalChild.call(this, command, args, { ...options, env: { ...(options?.env || process.env), ...inherited } }, callback);
  };
}
for (const name of ["exec", "execSync", "fork"]) cp[name] = function () { throw new Error("ISOLATED_SERVICE_DENIED: shell/fork subprocess is not a verification prerequisite"); };
// Native SQLite writes bypass Node's filesystem permission checks. Validate every
// database constructor too, including verifiers that discard the store env override.
const Module = require("node:module");
const load = Module._load;
Module._load = function (request, parent, isMain) {
  const exported = load.apply(this, arguments);
  if (request === "better-sqlite3" || /[/\\]better-sqlite3(?:[/\\]lib[/\\]index\.js)?$/.test(request)) {
    return new Proxy(exported, {
      construct(target, args) {
        if (typeof args[0] === "string" && args[0] !== ":memory:" && args[0] !== "") assertOwned(root, args[0]);
        return Reflect.construct(target, args);
      },
      apply(target, receiver, args) {
        if (typeof args[0] === "string" && args[0] !== ":memory:" && args[0] !== "") assertOwned(root, args[0]);
        return Reflect.apply(target, receiver, args);
      },
    });
  }
  return exported;
};
const allowed = new Set(String(process.env.EVEJS_VERIFY_PORTS || "").split(",").map(Number));
if (!allowed.size || allowed.has(0)) throw new Error("Isolated verification requires explicit market ports");
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const port = Number(typeof options === "object" ? options.port : options);
  const host = typeof options === "object" ? options.host : typeof args[1] === "string" ? args[1] : "localhost";
  if (!allowed.has(port) || ![undefined, "localhost", "127.0.0.1", "::1"].includes(host)) {
    const error = new Error(`ISOLATED_SERVICE_DENIED: ${host}:${port}`);
    error.code = "ISOLATED_SERVICE_DENIED";
    throw error;
  }
  return original.apply(this, args);
};
// Verification scripts do not need listeners. Failing here also catches accidental server boot.
net.Server.prototype.listen = function () { throw new Error("ISOLATED_SERVICE_DENIED: verifier tried to start a listener"); };
require("node:dgram").createSocket = function () { throw new Error("ISOLATED_SERVICE_DENIED: UDP is not a verification prerequisite"); };
