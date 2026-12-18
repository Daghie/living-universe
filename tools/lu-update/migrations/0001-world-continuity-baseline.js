"use strict";

// Historical contract: preserve compatible population21 worlds while converting
// their old storage representation to frozen layout6. This is NOT a policy17->21
// migration. Keep this source/contract immutable after release.
const { readPopulationSnapshot, writePopulationSnapshot } = require("../populationCompatibility");

module.exports = {
  level: 1,
  description: "Preserve the existing living world and convert compatible population21 storage to layout6",
  contract: {
    source: { populationRevision: 21, territoryVersion: 1, storageSchemaVersions: [1, 2, 3, 4, 5, 6] },
    target: { populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 6, rowSplitRevision: 2 },
  },
  preservation: ["livingUniverseV6"],
  check(db) {
    const source = readPopulationSnapshot({ db });
    if (!source.ok) return { ok: false, reason: source.reason };
    if (!source.present || source.empty) return { ok: true };
    return { ok: source.contract.populationRevision === 21 && source.contract.territoryVersion === 1,
      reason: "This named migration supports population21 with territory1; it cannot replace an unsupported population." };
  },
  apply(db) {
    const source = readPopulationSnapshot({ db });
    if (!source.ok) throw new Error(source.reason);
    if (source.present && !source.empty) writePopulationSnapshot({ db, state: source.state });
  },
};
