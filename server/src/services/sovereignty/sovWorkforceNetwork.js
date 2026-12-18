"use strict";

const MAX_IMPORT_SOURCES = 3;

// CCP's Equinox rules: alliance-owned gate connections, transit intermediates,
// and at most three sources at an importing Hub. Produced workforce stays local.
function buildWorkforceNetwork({ hubsByID, hubsBySolarSystemID, systems, getNeighbors, getLocalWorkforce }) {
  const reachableByHubID = new Map();
  const exportsByHubID = new Map();
  const importsByHubID = new Map();
  function isOwnedHub(hub) {
    const system = hub && systems[String(hub.solarSystemID)];
    return Boolean(hub && hub.allianceID && system &&
      Number(system.allianceID) === hub.allianceID &&
      Number(system.infrastructureHubID) === hub.hubID);
  }
  function reachableSystems(hub) {
    if (reachableByHubID.has(hub.hubID)) return reachableByHubID.get(hub.hubID);
    const reachable = new Set();
    reachableByHubID.set(hub.hubID, reachable);
    if (!isOwnedHub(hub)) return reachable;
    const visited = new Set([hub.solarSystemID]);
    const queue = [hub.solarSystemID];
    for (let index = 0; index < queue.length; index += 1) {
      for (const systemID of getNeighbors(queue[index])) {
        if (visited.has(systemID)) continue;
        visited.add(systemID);
        const candidate = hubsBySolarSystemID.get(systemID);
        if (!isOwnedHub(candidate) || candidate.allianceID !== hub.allianceID) continue;
        reachable.add(systemID);
        if (candidate.workforceConfiguration.mode === "transit") queue.push(systemID);
      }
    }
    return reachable;
  }
  function sourceIDs(hub) {
    return hub.workforceConfiguration.sourceSystemIDs.slice(0, MAX_IMPORT_SOURCES);
  }
  const importers = [...hubsByID.values()].filter((hub) =>
    isOwnedHub(hub) && hub.workforceConfiguration.mode === "import");
  for (const source of hubsByID.values()) {
    if (source.workforceConfiguration.mode !== "export") continue;
    const reserved = Math.max(0, Math.min(
      getLocalWorkforce(source), source.workforceConfiguration.amount,
    ));
    let destinationSystemID = source.workforceConfiguration.destinationSystemID;
    if (!destinationSystemID) {
      // Retained configurations may have an unassigned exporter. A single
      // requesting importer can claim it; ambiguous claims never duplicate it.
      const claimants = importers.filter((hub) => hub.allianceID === source.allianceID &&
        hub.hubID !== source.hubID && sourceIDs(hub).includes(source.solarSystemID));
      if (claimants.length === 1) destinationSystemID = claimants[0].solarSystemID;
    }
    const destination = hubsBySolarSystemID.get(destinationSystemID);
    const connected = Boolean(isOwnedHub(source) && isOwnedHub(destination) &&
      destination.hubID !== source.hubID && destination.allianceID === source.allianceID &&
      destination.workforceConfiguration.mode === "import" &&
      sourceIDs(destination).includes(source.solarSystemID) &&
      reachableSystems(source).has(destinationSystemID));
    exportsByHubID.set(source.hubID, { destinationSystemID, reserved, connected });
  }
  for (const hub of hubsByID.values()) {
    if (hub.workforceConfiguration.mode !== "import") continue;
    importsByHubID.set(hub.hubID, sourceIDs(hub).map((sourceSystemID) => {
      const source = hubsBySolarSystemID.get(sourceSystemID);
      const transfer = source && exportsByHubID.get(source.hubID);
      return { sourceSystemID, amount: transfer && transfer.connected &&
        transfer.destinationSystemID === hub.solarSystemID ? transfer.reserved : 0 };
    }));
  }
  return { exportsByHubID, importsByHubID, reachableSystems, isOwnedHub };
}

module.exports = { MAX_IMPORT_SOURCES, buildWorkforceNetwork };
