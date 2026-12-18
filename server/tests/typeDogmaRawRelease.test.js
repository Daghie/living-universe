"use strict";

// The typeDogma table is parsed once and then normalized into a second set of records. The
// normalized half used to keep the parsed half alive: the lazy accessors closed over the whole
// payload, and nothing in the server reads `.counts`, so the closure that kept the raw
// 26,724-record type table reachable was never released (43 MB of a 1.25 GB static-data load,
// measured 2026-10-31 with perf-ramstatic). These cases pin that the raw table is unreachable
// once the normalized one exists, and that nothing the accessors return changed.

require("./helpers/testEnv")();

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const v8 = require("node:v8");
const vm = require("node:vm");

// `node --test` is not started with --expose-gc; this is the supported way to get a collector
// handle without the flag.
v8.setFlagsFromString("--expose-gc");
const collect = vm.runInNewContext("gc");

const readerPath = require.resolve("../src/services/_shared/staticJsonTableReader");
const referenceDataPath = require.resolve("../src/services/_shared/referenceData");
const reader = require(readerPath);
const { resolveDataDir } = require("../src/gameStore/storeRoot");

function fixturePayload() {
  const typesByTypeID = {
    // Already-normalized shape, as the generated table ships.
    "587": {
      typeID: 587,
      typeName: "Rifter",
      groupID: 25,
      attributes: { "9": 450, "37": 380.5 },
      effects: [11, 12],
    },
    // Keys that normalize to the same attribute count once; string numbers coerce; zero and
    // negative IDs are dropped.
    "100": {
      _key: 100,
      name: "Coerced",
      attributes: { "7": "1.5", "07": 2, "0": 9, "-3": 4, "12": "not a number" },
      effects: ["5", 0, -1, 6],
    },
    // The array form of the same data.
    "200": {
      typeID: 200,
      dogmaAttributes: [{ attributeID: 4, value: "3" }, { attributeID: 0, value: 1 }],
      dogmaEffects: [{ effectID: 8 }, { effectID: 0 }],
    },
    // No usable ID: skipped.
    "bad": { typeID: 0, attributes: { "1": 1 } },
    "nullrow": null,
  };
  // Enough weight that a retained raw table is unmistakable if the WeakRef check is skipped.
  for (let index = 0; index < 300; index += 1) {
    typesByTypeID[String(10000 + index)] = {
      typeID: 10000 + index,
      typeName: `Filler ${index}`,
      attributes: { "9": index, "37": index / 2 },
      effects: [11],
    };
  }
  return {
    source: { build: 1 },
    counts: { types: 999, custom: 7 },
    attributeTypesByID: {
      "9": { attributeID: 9, attributeName: "hp", displayName: { en: "Structure HP" } },
      "x": { attributeID: 0 },
    },
    effectTypesByID: {
      "11": { effectID: 11, name: "online", modifierInfo: [{ func: "ItemModifier", operation: 2 }] },
    },
    typesByTypeID,
  };
}

function writeFixture(payload) {
  const dir = path.join(resolveDataDir(), "typeDogma");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(payload));
}

// Loads referenceData fresh with the reader patched to hand back WeakRefs to the parsed tree.
function loadFresh() {
  const originalRead = reader.readStaticJsonTable;
  const parsed = [];
  reader.readStaticJsonTable = function patched(...args) {
    const result = originalRead.apply(this, args);
    if (result.success && args[0] === "typeDogma") {
      parsed.push({
        payload: new WeakRef(result.data),
        types: new WeakRef(result.data.typesByTypeID),
      });
    }
    return result;
  };
  delete require.cache[referenceDataPath];
  try {
    const referenceData = require(referenceDataPath);
    return { referenceData, parsed, restore: () => { reader.readStaticJsonTable = originalRead; } };
  } catch (error) {
    reader.readStaticJsonTable = originalRead;
    throw error;
  }
}

async function settle() {
  // A WeakRef target is kept alive until the end of the job that created or dereferenced it.
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    collect();
  }
}

test("typeDogma accessors return the normalized values the table always produced", () => {
  writeFixture(fixturePayload());
  const { referenceData, restore } = loadFresh();
  try {
    const table = referenceData.readStaticTable(referenceData.TABLE.TYPE_DOGMA);
    const types = table.typesByTypeID;

    assert.deepEqual(Object.keys(types).sort(), [
      "100", "200", ...Array.from({ length: 300 }, (_, index) => String(10000 + index)), "587",
    ].sort());
    assert.deepEqual(types["587"], {
      typeID: 587,
      typeName: "Rifter",
      groupID: 25,
      attributeCount: 2,
      effectCount: 2,
      attributes: { "9": 450, "37": 380.5 },
      effects: [11, 12],
    });
    assert.deepEqual(types["100"], {
      _key: 100,
      name: "Coerced",
      typeID: 100,
      typeName: "Coerced",
      attributeCount: 2,
      effectCount: 2,
      attributes: { "7": 2, "12": "not a number" },
      effects: [5, 6],
    });
    assert.deepEqual(types["200"], {
      typeID: 200,
      dogmaAttributes: [{ attributeID: 4, value: "3" }, { attributeID: 0, value: 1 }],
      dogmaEffects: [{ effectID: 8 }, { effectID: 0 }],
      typeName: "",
      attributeCount: 1,
      effectCount: 1,
      attributes: { "4": 3 },
      effects: [8],
    });
    assert.deepEqual(Object.keys(table.attributeTypesByID), ["9"]);
    assert.equal(table.attributeTypesByID["9"].displayName, "Structure HP");
    assert.deepEqual(table.effectTypesByID["11"].modifierInfo, [
      { func: "ItemModifier", operation: 2 },
    ]);
    assert.deepEqual(table.source, { build: 1 });

    // 303 usable types: 587, 100, 200 and 300 fillers. Attributes 2 + 2 + 1 + 600; effects 2 + 2 + 1 + 300.
    assert.deepEqual(table.counts, {
      types: 303,
      custom: 7,
      attributeTypes: 1,
      effectTypes: 1,
      totalAttributes: 605,
      totalEffects: 305,
    });
  } finally {
    restore();
  }
});

test("counts read before the types still builds both, and stays correct afterwards", () => {
  writeFixture(fixturePayload());
  const { referenceData, restore } = loadFresh();
  try {
    const table = referenceData.readStaticTable(referenceData.TABLE.TYPE_DOGMA);
    const counts = table.counts;
    assert.equal(counts.types, 303);
    assert.equal(counts.totalAttributes, 605);
    assert.equal(Object.keys(table.typesByTypeID).length, 303);
    assert.equal(table.counts, counts);
  } finally {
    restore();
  }
});

test("the parsed type table is unreachable once the normalized one is built, counts never read", async () => {
  writeFixture(fixturePayload());
  const { referenceData, parsed, restore } = loadFresh();
  try {
    const table = referenceData.readStaticTable(referenceData.TABLE.TYPE_DOGMA);
    // Not read yet: the raw table is the only source of the types and has to stay.
    assert.equal(parsed.length, 1);
    await settle();
    assert.notEqual(parsed[0].types.deref(), undefined, "raw types must survive until first read");

    assert.equal(Object.keys(table.typesByTypeID).length, 303);
    // `.counts` is deliberately not read: the server never reads it, and the closure behind it is
    // what used to hold the raw payload.
    await settle();
    assert.equal(parsed[0].types.deref(), undefined, "raw typesByTypeID is still reachable");
    assert.equal(parsed[0].payload.deref(), undefined, "raw payload is still reachable");

    // And the cached table still answers from the normalized records.
    assert.equal(table.typesByTypeID["587"].typeName, "Rifter");
    assert.equal(referenceData.readStaticTable(referenceData.TABLE.TYPE_DOGMA), table);
    assert.equal(table.counts.types, 303);
  } finally {
    restore();
  }
});
