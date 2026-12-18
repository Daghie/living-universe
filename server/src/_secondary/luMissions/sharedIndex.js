"use strict";

// Mission builder v1 (#565): the one agent index every generated-mission generator shares (agentIndex.js),
// built on first use from the static agent table and never rebuilt. Wiring only: the engine reads are
// injected so tests need no world.

const { createAgentIndex } = require("./agentIndex");

function createSharedAgentIndex(engine) {
  return createAgentIndex({
    // As-built rows when the authority has them (no per-agent copies of the 10,000 agents).
    listAgents: () => (typeof engine.agentAuthority.listAgentsAsBuilt === "function"
      ? engine.agentAuthority.listAgentsAsBuilt()
      : engine.agentAuthority.listAgents()),
    // The project's one band rule (space/securityBands: 0.45 and up high-sec, above 0 low-sec, else null-sec).
    securityBandOf: (systemID) => engine.securityBands.getSecurityBand(systemID),
    pirateKeyOf: (systemID) => engine.pirateFactionPolicy.resolvePirateFactionKeyForSystem(systemID),
  });
}

let shared = null;

function sharedAgentIndex(engine) {
  if (!shared) shared = createSharedAgentIndex(engine);
  return shared;
}

module.exports = { createSharedAgentIndex, sharedAgentIndex, _testing: { reset() { shared = null; } } };
