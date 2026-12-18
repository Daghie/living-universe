"use strict";

const { isolation } = require("./helpers/isolatedGameStore");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const tableDirectory = path.join(isolation.dataDir, "celestials");
const tablePath = path.join(tableDirectory, "data.json");
const expected = {
  source: { provider: "integration fixture" },
  count: 2,
  celestials: [
    { itemID: 40000001, position: { x: 1, y: 2, z: 3 } },
    { itemID: 40000002, name: "escaped \\\" brace }" },
  ],
};
fs.mkdirSync(tableDirectory, { recursive: true });
fs.writeFileSync(tablePath, JSON.stringify(expected, null, 2));

const database = require("../src/gameStore");

test("game store loads celestials through the bounded array reader", (t) => {
  const ordinaryReadFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function guardedReadFileSync(filePath, ...args) {
    if (path.resolve(String(filePath)) === path.resolve(tablePath)) {
      throw new Error("whole-file celestial read is forbidden");
    }
    return ordinaryReadFileSync.call(this, filePath, ...args);
  });

  const result = database.read("celestials", "");
  assert.equal(result.success, true);
  assert.deepEqual(result.data, expected);
});
