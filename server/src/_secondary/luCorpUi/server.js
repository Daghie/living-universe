"use strict";

// LU Corp UI v2 (owner order 10, 22 Nov 2026): our own corp window that replaces Tokeiito's LU Corp window when luCorpUiMode is ours.
// Its own RPC service (luCorpUi) and its own client module sent at login through clientDelivery; no
// Neocom button of its own (it takes over the existing LU Corp one). It reads and acts on the same corp as his window, through the same back end
// (adapter.js). Which window players get is the LU Monitor Sandbox switch luCorpUiMode (mode.js),
// read at each login. docs/CLIENT-UI-DELIVERY.md

const fs = require("node:fs");
const path = require("node:path");

const engine = require(path.join(__dirname, "../../modApi"));
const config = require(path.join(__dirname, "../../config"));
const log = require(path.join(__dirname, "../../utils/logger"));
const { getDefaultClientLoginDelivery } = require(path.join(__dirname, "..", "clientDelivery", "clientLoginDelivery"));
const { stripPython } = require(path.join(__dirname, "..", "clientDelivery", "clientPythonSource"));
const { readMode, storedMode, V2_PARKED } = require("./mode");
const { MODULE_ID, SERVICE_NAME, VERSION, createLuCorpUiService } = require("./service");
const { createLuCorpUiAdapter } = require("./adapter");

const CLIENT_SOURCE = path.join(__dirname, "client", "corpUi.py");
// Mode tokeiito: players get nothing of ours, so the module is one line that installs nothing. Its
// bootstrap still rides the login (about 4 KB), which lets a switch to ours apply at the next
// login without a restart.
const IDLE_SOURCE = "def install(sm, session, is_ready):\n    return None\n";

// Read at each login: the mode goes in as the module's first line, so the window knows it without a call.
function readClientSource(mode = readMode(config)) {
  if (mode === "tokeiito") return IDLE_SOURCE;
  return `LU_CORP_UI_MODE = ${JSON.stringify(mode)}\n` + stripPython(fs.readFileSync(CLIENT_SOURCE, "utf8"));
}

function exec(runtimeContext) {
  const delivery = getDefaultClientLoginDelivery({ log });
  const { buildCorpDependencies } = require(path.join(__dirname, "..", "playerCorporations", "luCommandBridge"));
  const service = createLuCorpUiService({
    BaseService: engine.baseService,
    delivery,
    adapter: createLuCorpUiAdapter({ corp: buildCorpDependencies() }),
    getMode: () => readMode(config),
  });
  runtimeContext.serviceManager.register(service);
  delivery.register({ id: MODULE_ID, serviceName: SERVICE_NAME, version: VERSION, readSource: () => readClientSource() });
  log.info(`[LuCorpUi] v${VERSION} registered; players get mode "${readMode(config)}"${V2_PARKED ? " (LU Corp v2 is parked until after 1.0)" : " (LU Monitor Sandbox, next login)"}`);
  if (V2_PARKED && storedMode(config) === "ours") {
    log.info('[LuCorpUi] luCorpUiMode "ours" is stored but ignored: LU Corp v2 is parked, players get LU Corp (Tokeiito\'s window)');
  }
}

module.exports = {
  CLIENT_SOURCE,
  IDLE_SOURCE,
  enabled: true,
  serviceName: SERVICE_NAME,
  exec,
  readClientSource,
};
