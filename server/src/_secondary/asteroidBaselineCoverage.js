"use strict";

// A saved row, including an exhausted one, already wins over its authored
// baseline. Inspect only the generated rocks before copying the system ledger.
// Read row presence again on every call; retain no coverage or quantity cache.
function createBaselineCoverage({ canPersist, entityID }) {
  return function coveredBaseline(entities, existingEntities) {
    const saved = existingEntities && typeof existingEntities === "object" ? existingEntities : {};
    let generatedCount = 0;
    for (const entity of Array.isArray(entities) ? entities : []) {
      if (!canPersist(entity)) continue;
      generatedCount++;
      const id = entityID(entity);
      if (id > 0 && !saved[String(id)]) return null;
    }
    return { entities: saved, generatedCount, seededCount: 0 };
  };
}

module.exports = { createBaselineCoverage };
