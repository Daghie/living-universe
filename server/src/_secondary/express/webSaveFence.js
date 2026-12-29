"use strict";

// A web command answers "done" only when its rows are on disk (LU's save lane writes table by table).
function requireSaved(label, result) {
  if (result && result.success === true) return;
  require("../../utils/logger").error(`[EvejsWebGateway] ${label} durable flush failed`);
  throw new Error(`${label} durable flush failed`);
}

module.exports = { requireSaved };
