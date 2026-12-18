"use strict";

function createRuntimeContext(options = {}) {
  const serviceManager = options && options.serviceManager;
  if (!serviceManager || typeof serviceManager !== "object") {
    throw new TypeError("runtime context requires a serviceManager");
  }

  // Freeze the integration boundary, not the manager itself. The manager must
  // remain live as services and bound objects are registered during runtime.
  //
  // These four fields are the whole contract, and this factory is the only
  // producer of one. `ownerDiagnostics` used to be missing here while
  // `evejsWebGateway.js:327` read it, because the edge path hand-fabricated a
  // context-shaped object literal rather than calling this — so the shape a
  // consumer could rely on depended on which of two producers had built it.
  // gatewayEdgeProcess.worker.js calls this now and the literal is gone.
  return Object.freeze({
    serviceManager,
    gatewayRuntime: options.gatewayRuntime || null,
    // Secondary services register their hooks against this. Defaults to the
    // process-wide singleton so callers that do not pass one still work.
    extensions: options.extensions || require("./extensions").host,
    // Edge path only, and read LAZILY: a function the gateway calls at probe
    // time, not a value. null on the server/index.js path, where /health omits
    // its owner-load block rather than reporting a queue there is no IPC hop to
    // be behind.
    ownerDiagnostics: typeof options.ownerDiagnostics === "function"
      ? options.ownerDiagnostics
      : null,
  });
}

module.exports = {
  createRuntimeContext,
};
