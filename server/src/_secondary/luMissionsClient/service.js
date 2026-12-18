"use strict";

// LU missions client module (b27): the readiness call of client/missions.py, which shows LU
// missions in the client's Opportunities board and mission tracker. The module rides the login
// payload (clientDelivery); its bootstrap calls ClientReady here before it installs, and asks
// for the source here after login when the module did not fit inline. docs/CLIENT-UI-DELIVERY.md

const fs = require("node:fs");
const path = require("node:path");
const { stripPython } = require(path.join(__dirname, "..", "clientDelivery", "clientPythonSource"));

const MODULE_ID = "luMissionsClient";
const SERVICE_NAME = "luMissionsClient";
const VERSION = "1.0.0";
const CLIENT_SOURCE = path.join(__dirname, "client", "missions.py");
const MAX_REQUEST_BYTES = 1024;
const REQUEST_KEYS = new Set(["token", "version", "stage"]);
// The job board makes its rows soon after a character is chosen, and a row made before the
// module installs shows its error once. So this module asks sooner than the default (1.5 s):
// 24 tries 250 ms apart, the same 6 s in all.
const TIMING = Object.freeze({ connectAttempts: 24, connectRetryMs: 250 });

// Comment and blank lines emptied (clientPythonSource), line numbers kept.
function readClientSource() {
  return stripPython(fs.readFileSync(CLIENT_SOURCE, "utf8"));
}

function decodeRequest(args) {
  let raw = args && args.length > 0 && args[0] != null ? args[0] : "{}";
  if (raw && ["wstring", "token", "rawstr"].includes(raw.type)) raw = raw.value;
  if (Buffer.isBuffer(raw)) raw = raw.toString("utf8");
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_REQUEST_BYTES) {
    throw new Error("requests are bounded JSON text");
  }
  const parsed = JSON.parse(raw);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("request must be an object");
  const unexpected = Object.keys(parsed).find((key) => !REQUEST_KEYS.has(key));
  if (unexpected) throw new Error(`Unexpected field: ${unexpected}`);
  return parsed;
}

function createLuMissionsClientService({ BaseService, delivery }) {
  class LuMissionsClientService extends BaseService {
    constructor() {
      super(SERVICE_NAME);
    }

    // JSON text in and out, like the bootstrap expects (bootstrap.py request()).
    Handle_ClientReady(args, session) {
      try {
        if (!(Number(session && (session.characterID || session.charid)) > 0)) throw new Error("Select a character first.");
        const result = delivery.acknowledge(MODULE_ID, decodeRequest(args));
        if (!result.success) throw new Error(result.code);
        return JSON.stringify(result);
      } catch (error) {
        return JSON.stringify({ success: false, message: String(error && error.message || error).slice(0, 200) });
      }
    }
  }
  return new LuMissionsClientService();
}

// Registers the RPC service and the client module. Returns the delivery entry.
function registerLuMissionsClient({ BaseService, delivery, serviceManager }) {
  serviceManager.register(createLuMissionsClientService({ BaseService, delivery }));
  return delivery.register({
    id: MODULE_ID,
    serviceName: SERVICE_NAME,
    version: VERSION,
    timing: TIMING,
    // Read at each login, so an edited module reaches the next client to log in.
    readSource: readClientSource,
  });
}

module.exports = {
  CLIENT_SOURCE,
  MODULE_ID,
  SERVICE_NAME,
  TIMING,
  VERSION,
  createLuMissionsClientService,
  readClientSource,
  registerLuMissionsClient,
};
