"use strict";

// LU Corp's logger: the server's own, with the shape the corp modules call
// (log.info / warn / error(message, err) / debug).

const path = require("node:path");
const serverLog = require(path.join(__dirname, "..", "..", "utils", "logger"));

const LOG_PREFIX = "[PlayerCorporations]";

const log = {
  info(message) { serverLog.info(`${LOG_PREFIX} ${message}`); },
  warn(message) { serverLog.warn(`${LOG_PREFIX} ${message}`); },
  error(message, err) {
    serverLog.err(`${LOG_PREFIX} ${message}${err && err.message ? `: ${err.message}` : ""}`);
    if (err && err.stack) serverLog.debug(err.stack);
  },
  debug(message) { serverLog.debug(`${LOG_PREFIX} ${message}`); },
};

function setDebug() {}

module.exports = { LOG_PREFIX, setDebug, ...log, log };
