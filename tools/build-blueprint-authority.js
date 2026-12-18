"use strict";

// Distils Dhaginator's Law-33 BPO genesis library into the authority file the
// living economy actually reads. The source carries a great deal the server has
// no use for -- pilot counts, ratification notes, per-row category and group
// metadata, the invention and direct-output lists that belong to a
// manufacturing layer we have not built. What survives is the ownership claim:
// who holds which original, where their headquarters is, and which types may
// never come from a blueprint at all.
//
//   node tools/build-blueprint-authority.js <path-to-bpo-genesis-library.json>
//
// The source lives outside this repository, so the generated file is committed
// and this script exists to say exactly how it was produced.

const fs = require("fs");
const path = require("path");

const OUTPUT_PATH = path.join(
  __dirname,
  "..",
  "server",
  "src",
  "space",
  "npc",
  "ambientTraffic",
  "livingEconomyBlueprintAuthority.json",
);

function toPositiveInt(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : 0;
}

function build(sourcePath) {
  const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  if (String(source.schema) !== "x-eve.law33.bpo-genesis-library.v1") {
    throw new Error(`unexpected source schema ${source.schema}`);
  }

  const boundaryByTypeID = new Map();
  const corporations = [];
  let blueprintInstances = 0;

  for (const entry of source.corporations) {
    const corporationID = toPositiveInt(entry.corporationID);
    const stationID = toPositiveInt(entry.headquarters && entry.headquarters.stationID);
    if (!corporationID || !stationID) {
      throw new Error(`corporation ${entry.corporationName} has no id or headquarters`);
    }

    const seenBlueprintTypeIDs = new Set();
    const blueprints = [];
    for (const row of [...entry.genuineBpos, ...entry.pirateExceptionalBpos]) {
      const blueprintTypeID = toPositiveInt(row.blueprintTypeID);
      const productTypeID = toPositiveInt(row.productTypeID);
      if (!blueprintTypeID || !productTypeID) {
        throw new Error(`${entry.corporationName}: incomplete row ${row.blueprintName}`);
      }
      // One original per design per corporation. A duplicate would mint a second
      // item at genesis and quietly double the count.
      if (seenBlueprintTypeIDs.has(blueprintTypeID)) {
        throw new Error(
          `${entry.corporationName} claims ${row.blueprintName} twice`,
        );
      }
      seenBlueprintTypeIDs.add(blueprintTypeID);
      blueprints.push({
        blueprintTypeID,
        blueprintName: String(row.blueprintName),
        productTypeID,
        productName: String(row.productName),
        authorityClass: String(row.authorityClass),
      });
    }
    blueprints.sort((left, right) => left.blueprintTypeID - right.blueprintTypeID);
    blueprintInstances += blueprints.length;

    for (const row of entry.nonBpoBoundaries) {
      const typeID = toPositiveInt(row.typeID);
      if (!typeID) continue;
      if (!boundaryByTypeID.has(typeID)) {
        boundaryByTypeID.set(typeID, {
          typeID,
          name: String(row.name),
          boundaryClass: String(row.boundaryClass),
        });
      }
    }

    corporations.push({
      corporationID,
      corporationName: String(entry.corporationName),
      factionName: String(entry.factionName),
      headquarters: {
        stationID,
        stationName: String(entry.headquarters.stationName),
        solarSystemID: toPositiveInt(entry.headquarters.solarSystemID),
        solarSystemName: String(entry.headquarters.solarSystemName),
      },
      blueprints,
    });
  }

  corporations.sort((left, right) => left.corporationID - right.corporationID);
  const boundaryTypes = [...boundaryByTypeID.values()]
    .sort((left, right) => left.typeID - right.typeID);

  const expected = toPositiveInt(
    source.summary && source.summary.resultingBpoInstancesAcross13Corporations,
  );
  if (expected && expected !== blueprintInstances) {
    throw new Error(
      `distilled ${blueprintInstances} originals, source summary says ${expected}`,
    );
  }

  return {
    schema: "x-eve.living-economy.blueprint-authority.v1",
    source: String(source.schema),
    sourceAuditDigest: String(source.sourceAuditDigest),
    sourceDate: String(source.date),
    clientBuild: toPositiveInt(source.clientBuild),
    genesis: {
      materialEfficiency: 0,
      timeEfficiency: 0,
      original: true,
      corporations: corporations.length,
      blueprintInstances,
    },
    corporations,
    boundaryTypes,
  };
}

function main() {
  const sourcePath = process.argv[2];
  if (!sourcePath) {
    console.error("usage: node tools/build-blueprint-authority.js <bpo-genesis-library.json>");
    process.exit(1);
  }
  const authority = build(sourcePath);
  fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(authority, null, 2)}\n`, "utf8");
  console.log(
    `wrote ${path.relative(path.join(__dirname, ".."), OUTPUT_PATH)}: ` +
    `${authority.genesis.corporations} corporations, ` +
    `${authority.genesis.blueprintInstances} originals, ` +
    `${authority.boundaryTypes.length} boundary types`,
  );
}

if (require.main === module) {
  main();
}

module.exports = { build };
