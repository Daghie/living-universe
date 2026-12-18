"use strict";

// Delivers the in-game Server Health window (client/serverHealthWindow.py) to staff clients.
//
// The login handshake already sends the client a signedFunc that it runs (TiDi handler,
// portrait upload; see network/tcp/handshake.js). When serverHealthWindowEnabled is on and
// the account has a staff role, the handshake appends the lines built here. They load the
// window module from base64, so its source needs no escaping inside the signedFunc string,
// and run in their own try block, so a failure cannot stop the code before them.

const fs = require("fs");
const path = require("path");

const config = require(path.join(__dirname, "../../config"));
const {
  normalizeRoleValue,
  ROLEMASK_VIEW,
} = require(path.join(__dirname, "../account/accountRoleProfiles"));

const CLIENT_SOURCE_PATH = path.join(__dirname, "client", "serverHealthWindow.py");
const CLIENT_MODULE_NAME = "evejs_server_health";
const OPEN_NOTIFICATION = "OnEvejsServerHealthOpen";

let cachedEncodedSource = null;

function isServerHealthWindowEnabled() {
  return config.serverHealthWindowEnabled === true;
}

function isStaffRole(role) {
  return (normalizeRoleValue(role, 0n) & ROLEMASK_VIEW) !== 0n;
}

function shouldDeliverToAccount(accountRole) {
  return isServerHealthWindowEnabled() && isStaffRole(accountRole);
}

function readEncodedClientSource() {
  if (cachedEncodedSource === null) {
    const source = fs.readFileSync(CLIENT_SOURCE_PATH);
    // The handshake marshals the signedFunc as an ASCII byte string.
    if (source.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09))) {
      throw new Error(`${CLIENT_SOURCE_PATH} must be printable ASCII`);
    }
    cachedEncodedSource = source.toString("base64");
  }
  return cachedEncodedSource;
}

// Lines for the signedFunc. Single quotes only: the handshake wraps the joined source in a
// double-quoted Python string.
function buildServerHealthWindowSignedFuncSource() {
  return [
    "try:",
    " import base64, sys, types",
    ` _evejs_health = types.ModuleType('${CLIENT_MODULE_NAME}')`,
    " _evejs_health.__dict__['sm'] = sm",
    ` exec compile(base64.b64decode('${readEncodedClientSource()}'), '<evejs-server-health>', 'exec') in _evejs_health.__dict__`,
    ` sys.modules['${CLIENT_MODULE_NAME}'] = _evejs_health`,
    " _evejs_health.install()",
    " print 'SERVER_HEALTH_WINDOW:OK'",
    "except:",
    " import traceback",
    " traceback.print_exc()",
  ];
}

// Asks a client that has the window to open it. Returns false when the window is off, the
// session is not staff, or the session cannot receive notifications.
function requestServerHealthWindowOpen(session, tab = null) {
  if (
    !isServerHealthWindowEnabled() ||
    !session ||
    !isStaffRole(session.accountRole ?? session.role ?? session.rolesAtAll) ||
    typeof session.sendNotification !== "function"
  ) {
    return false;
  }
  return session.sendNotification(OPEN_NOTIFICATION, "clientID", [tab || null]) !== false;
}

module.exports = {
  CLIENT_SOURCE_PATH,
  OPEN_NOTIFICATION,
  buildServerHealthWindowSignedFuncSource,
  isServerHealthWindowEnabled,
  requestServerHealthWindowOpen,
  shouldDeliverToAccount,
};
