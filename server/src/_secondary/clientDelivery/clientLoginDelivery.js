"use strict";

// Ships client Python to the EVE client at login. The handshake sends the client one
// Python expression to eval (the TiDi signedFunc); each registered module wraps that
// expression so the original still runs and returns its value, then runs the shared
// bootstrap (bootstrap.py) with the module's own source. The bootstrap waits for a
// character, asks the module's RPC service whether this server sent it, and calls the
// module's install(sm, session, is_ready). docs/CLIENT-UI-DELIVERY.md.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const HOOK_KEY = Symbol.for("lu.clientLoginDelivery.v1");
const BOOTSTRAP_PATH = path.join(__dirname, "bootstrap.py");
const MARSHAL_STRING_TYPE = 0x74;
// The handoff this method came from shipped about 120 KiB of encoded source and set
// 256 KiB. Nothing larger has been tried on the client.
const DEFAULT_MAX_MARSHALED_BYTES = 256 * 1024;
// A login over this still goes, with one WARN per server process: the next module added could
// push it over the cap. server/tests/clientLoginDeliveryHandshake.test.js fails past it.
const LOGIN_BUDGET_BYTES = 240 * 1024;
// A module too big to ride along inline goes as its bootstrap only; the client then asks
// the module's ClientReady for its source (stage "source") after login. RPC replies are
// ordinary game packets (the client's MaxPacketSize is 10 MiB, network/gameFrame.js).
// A staff login carries the stock Server Health window (about 43 KB) in the same
// expression, which pushed LU Command past the cap on 261115.2.
const SOURCE_STAGE = "source";
// b28: a module whose deflated, base64 source is over this goes as its bootstrap only, for every
// role, so a big window (LU Command is about 217 KB) never takes the login near its cap. The client
// fetches its source right after login, the path staff already used since #523.
const INLINE_SOURCE_LIMIT_BYTES = 64 * 1024;
const MODULE_ID_PATTERN = /^[a-z][a-zA-Z0-9]{1,40}$/;

const DEFAULT_TIMING = Object.freeze({
  initialWaitAttempts: 240,
  initialWaitMs: 500,
  connectAttempts: 6,
  connectRetryMs: 1500,
});

function readEnvelope(marshaled) {
  if (
    !Buffer.isBuffer(marshaled) ||
    marshaled.length < 5 ||
    marshaled[0] !== MARSHAL_STRING_TYPE ||
    marshaled.readUInt32LE(1) !== marshaled.length - 5
  ) {
    throw new Error("unsupported login expression envelope");
  }
  return marshaled.subarray(5).toString("ascii");
}

function writeEnvelope(text) {
  const data = Buffer.from(text, "ascii");
  const header = Buffer.alloc(5);
  header[0] = MARSHAL_STRING_TYPE;
  header.writeUInt32LE(data.length, 1);
  return Buffer.concat([header, data]);
}

function pyString(value) {
  return JSON.stringify(String(value));
}

function createClientLoginDelivery(options = {}) {
  const readFile = options.readFile || ((file) => fs.readFileSync(file, "utf8"));
  const log = options.log || null;
  const maxMarshaledBytes = options.maxMarshaledBytes || DEFAULT_MAX_MARSHALED_BYTES;
  const budgetBytes = options.budgetBytes || LOGIN_BUDGET_BYTES;
  const inlineLimitBytes = options.inlineLimitBytes || INLINE_SOURCE_LIMIT_BYTES;
  let budgetWarned = false;
  const modules = new Map();

  function register(definition) {
    const id = String(definition && definition.id || "");
    if (!MODULE_ID_PATTERN.test(id)) throw new Error(`client module id must match ${MODULE_ID_PATTERN}`);
    if (!definition.serviceName || typeof definition.readSource !== "function") {
      throw new Error(`client module ${id} needs a serviceName and readSource()`);
    }
    const entry = Object.freeze({
      id,
      serviceName: String(definition.serviceName),
      version: String(definition.version || "0"),
      readSource: definition.readSource,
      // A fresh token per server process: a client still running an older
      // process's code is told it is stale instead of being trusted.
      token: crypto.randomUUID(),
      timing: { ...DEFAULT_TIMING, ...(definition.timing || {}) },
    });
    modules.set(id, entry);
    return entry;
  }

  function unregister(id) {
    modules.delete(id);
  }

  // The deflated source is kept per registered entry (one string each, dropped with the entry) and reused while
  // readSource() still returns the same text: a big module is measured at every login and sent again at the
  // source fetch, and level-9 deflate of the whole module was the cost of each. A changed text is encoded afresh.
  const encodedSources = new WeakMap();
  function encodeModuleSource(entry) {
    const text = entry.readSource();
    const cached = encodedSources.get(entry);
    if (cached && cached.text === text) return cached.source64;
    const source64 = zlib.deflateSync(Buffer.from(text, "utf8"), { level: 9 }).toString("base64");
    encodedSources.set(entry, { text, source64 });
    return source64;
  }

  // module64: the deflated module that rides in the login expression. Empty: _lu_source64 is
  // empty and the bootstrap fetches it (stage "source").
  function buildModuleExpression(entry, module64) {
    const bootstrap = readFile(BOOTSTRAP_PATH);
    const source = [
      "# coding: utf-8",
      `_lu_module_id = ${pyString(entry.id)}`,
      `_lu_service = ${pyString(entry.serviceName)}`,
      `_lu_token = ${pyString(entry.token)}`,
      `_lu_version = ${pyString(entry.version)}`,
      `_lu_initial_wait_attempts = ${entry.timing.initialWaitAttempts}`,
      `_lu_initial_wait_ms = ${entry.timing.initialWaitMs}`,
      `_lu_connect_attempts = ${entry.timing.connectAttempts}`,
      `_lu_connect_retry_ms = ${entry.timing.connectRetryMs}`,
      bootstrap,
    ].join("\n");
    // The bootstrap goes deflated too: each module carries its own copy, about 10 KB as
    // plain base64 and under 4 KB deflated, and the player login runs close to its cap.
    const encoded = zlib.deflateSync(Buffer.from(source, "utf8"), { level: 9 }).toString("base64");
    // The module goes deflated (about four times smaller) and as a global beside the
    // bootstrap, not inside it, so it is base64-encoded once rather than twice.
    return `eval(compile(__import__('zlib').decompress(__import__('base64').b64decode('${encoded}')), ` +
      `'<lu-${entry.id}-login>', 'exec'), ` +
      `{'__builtins__': __builtins__, '_lu_context': globals(), '_lu_source64': '${module64}'})`;
  }

  const wrap = (run, expression) => `(lambda _lu_result: (${run}, _lu_result)[1])(${expression})`;
  const fits = (expression) => Buffer.byteLength(expression, "ascii") + 5 <= maxMarshaledBytes;

  // Each module is wrapped separately, so one that fails to build is left out and
  // the rest, and the stock expression, still go. A module goes inline when it fits,
  // else as its bootstrap only (the client fetches the source after login); it is left
  // out only when not even the bootstrap fits.
  function compose(marshaled) {
    if (modules.size === 0) return marshaled;
    let expression = readEnvelope(marshaled);
    for (const entry of modules.values()) {
      try {
        const source64 = encodeModuleSource(entry);
        const big = source64.length > inlineLimitBytes;
        let wrapped = big ? null : wrap(buildModuleExpression(entry, source64), expression);
        if (!wrapped || !fits(wrapped)) {
          wrapped = wrap(buildModuleExpression(entry, ""), expression);
          if (!fits(wrapped)) throw new Error(`payload would exceed ${maxMarshaledBytes} bytes`);
          if (log && log.info) {
            log.info(`[ClientDelivery] ${entry.id} source fetched after login (${big
              ? `its source is ${source64.length} bytes, over the ${inlineLimitBytes}-byte inline limit`
              : `inline it would exceed ${maxMarshaledBytes} bytes`})`);
          }
        }
        expression = wrapped;
      } catch (error) {
        if (log) log.warn(`[ClientDelivery] ${entry.id} not sent: ${error && error.message}`);
      }
    }
    const composed = writeEnvelope(expression);
    if (composed.length > budgetBytes && !budgetWarned && log) {
      budgetWarned = true;
      log.warn(`[ClientDelivery] login payload ${composed.length} bytes is over its ${budgetBytes}-byte budget ` +
        `(cap ${maxMarshaledBytes}); a module that no longer fits inline is fetched after login`);
    }
    return composed;
  }

  // The bootstrap's readiness call. Answers what the client must compare.
  function acknowledge(id, request) {
    const entry = modules.get(id);
    if (!entry) return { success: false, code: "MODULE_NOT_REGISTERED" };
    if (!request || request.token !== entry.token || request.version !== entry.version) {
      return { success: false, code: "STALE_CLIENT_CODE" };
    }
    if (request.stage === SOURCE_STAGE) {
      return { success: true, token: entry.token, version: entry.version, stage: SOURCE_STAGE, source64: encodeModuleSource(entry) };
    }
    return { success: true, token: entry.token, version: entry.version, stage: String(request.stage || "") };
  }

  return Object.freeze({ register, unregister, compose, acknowledge, modules });
}

let defaultDelivery = null;

// The handshake finds the delivery through a global symbol, so it needs no require
// into _secondary and a server with no client modules sends the stock login.
function getDefaultClientLoginDelivery(options = {}) {
  if (!defaultDelivery) {
    defaultDelivery = createClientLoginDelivery(options);
    globalThis[HOOK_KEY] = defaultDelivery;
  }
  return defaultDelivery;
}

module.exports = {
  DEFAULT_MAX_MARSHALED_BYTES,
  INLINE_SOURCE_LIMIT_BYTES,
  LOGIN_BUDGET_BYTES,
  HOOK_KEY,
  SOURCE_STAGE,
  createClientLoginDelivery,
  getDefaultClientLoginDelivery,
  readEnvelope,
  writeEnvelope,
};
