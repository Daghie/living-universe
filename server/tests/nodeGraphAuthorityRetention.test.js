"use strict";

// nodeGraphAuthority reads the whole dungeonAuthority file (~68 MB, ~200 MB parsed) to get one
// table out of it. The only thing it ever reads is clientData.tables.nodeGraphsByID, so that is
// all it keeps; the rest of the parsed file must be unreachable once the table is picked out.

require("./helpers/testEnv")();

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const v8 = require("node:v8");
const vm = require("node:vm");

v8.setFlagsFromString("--expose-gc");
const collect = vm.runInNewContext("gc");

const readerPath = require.resolve("../src/services/_shared/staticJsonTableReader");
const authorityPath = require.resolve("../src/services/nodegraph/nodeGraphAuthority");
const reader = require(readerPath);
const { compileGraphDefinition } = require("../src/services/nodegraph/nodeGraphCompiler");
const { resolveDataDir } = require("../src/gameStore/storeRoot");

const SERVER_GRAPH = {
  nodes: {
    "d1cd6c5f-e086-47ce-aa1f-8291d2cb6a92": {
      connections: { output: ["cd81d941-4105-49fc-9822-d2b630007a72"] },
      position: [1, 4],
      nodeType: 1,
      nodeParameters: {},
    },
    "cd81d941-4105-49fc-9822-d2b630007a72": {
      connections: { output: [] },
      position: [5, 4],
      nodeType: 19,
      nodeParameters: { blackboard_value: { value: "1" }, blackboard_key: { value: "CLEANUP" } },
    },
  },
  name: "Fixture - Server",
  tags: ["server", "dungeon"],
};
const CLIENT_GRAPH = { nodes: {}, name: "Fixture - Client", tags: ["client"] };

function writeAuthority() {
  const templatesByID = {};
  for (let index = 0; index < 400; index += 1) {
    templatesByID[`fixture:${index}`] = { templateID: `fixture:${index}`, populationHints: { index, pad: "x".repeat(200) } };
  }
  const dir = path.join(resolveDataDir(), "dungeonAuthority");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify({
    version: 1,
    templatesByID,
    indexes: { byFamily: { ice: Object.keys(templatesByID) } },
    clientData: {
      resourceFiles: ["a.json"],
      tables: {
        dungeonsByID: { "1": { dungeonID: 1 } },
        nodeGraphsByID: { "988": SERVER_GRAPH, "5": CLIENT_GRAPH },
      },
    },
  }));
}

function loadFresh() {
  const original = reader.readStaticJsonTable;
  const parsed = [];
  reader.readStaticJsonTable = function patched(...args) {
    const result = original.apply(this, args);
    if (result.success && args[0] === "dungeonAuthority") {
      parsed.push({
        file: new WeakRef(result.data),
        templates: new WeakRef(result.data.templatesByID),
      });
    }
    return result;
  };
  delete require.cache[authorityPath];
  try {
    return { authority: require(authorityPath), parsed, restore: () => { reader.readStaticJsonTable = original; } };
  } catch (error) {
    reader.readStaticJsonTable = original;
    throw error;
  }
}

async function settle() {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    collect();
  }
}

test("node graphs resolve exactly as they did from the whole parsed file", () => {
  writeAuthority();
  const { authority, restore } = loadFresh();
  try {
    assert.deepEqual(authority.listGraphIDs().sort((a, b) => a - b), [5, 988]);
    assert.deepEqual(
      authority.getGraphDefinition(988),
      compileGraphDefinition({ ...SERVER_GRAPH, graphID: 988 }),
    );
    assert.deepEqual(authority.getClientGraphDefinition(5), CLIENT_GRAPH);
    assert.equal(authority.getClientGraphDefinition(988), null);
    assert.throws(() => authority.getGraphDefinition(5), (error) => /SERVER_GRAPH_REQUIRED/.test(String(error.code || error.message)));
    assert.throws(() => authority.getGraphDefinition(77), (error) => /NODEGRAPH_NOT_FOUND/.test(String(error.code || error.message)));

    // Cleared, it reads the file again.
    authority.clearCache();
    assert.deepEqual(authority.listGraphIDs().sort((a, b) => a - b), [5, 988]);
  } finally {
    restore();
  }
});

test("only the node graph table outlives the read of the dungeon authority file", async () => {
  writeAuthority();
  const { authority, parsed, restore } = loadFresh();
  try {
    assert.deepEqual(authority.listGraphIDs().sort((a, b) => a - b), [5, 988]);
    assert.equal(parsed.length, 1);
    await settle();
    assert.equal(parsed[0].file.deref(), undefined, "the parsed dungeonAuthority file is still reachable");
    assert.equal(parsed[0].templates.deref(), undefined, "the parsed templates are still reachable");
    // And the table kept is enough to answer.
    assert.equal(authority.getGraphDefinition(988).name, "Fixture - Server");
  } finally {
    restore();
  }
});

test("a missing dungeon authority file is still NODEGRAPH_AUTHORITY_UNAVAILABLE", () => {
  fs.rmSync(path.join(resolveDataDir(), "dungeonAuthority"), { recursive: true, force: true });
  const { authority, restore } = loadFresh();
  try {
    assert.throws(
      () => authority.listGraphIDs(),
      (error) => /NODEGRAPH_AUTHORITY_UNAVAILABLE/.test(String(error.code || error.message)),
    );
  } finally {
    restore();
  }
});
