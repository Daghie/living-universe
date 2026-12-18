"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createIndustryHistoryRows, COLLECTION_PATH, ROW_PREFIX } = require("../src/_secondary/industryHistoryRows");

test("history documents stay independent NPC rows and owner mutations keep the warm index current", () => {
  let root = { unrelated: { value: 42 }, [ROW_PREFIX + "one"]: { totalID: "one", jobs: 1 } };
  let enumerations = 0;
  function watched(value) {
    return new Proxy(value, { ownKeys: target => { enumerations += 1; return Reflect.ownKeys(target); } });
  }
  root = watched(root);
  const writes = [];
  const database = {
    read: (_table, rowPath) => rowPath === "/" ? { success: true, data: root }
      : Object.hasOwn(root, rowPath.slice(1)) ? { success: true, data: root[rowPath.slice(1)] }
        : { success: false, errorMsg: "ENTRY_NOT_FOUND" },
    write: (_table, rowPath, row) => { writes.push(rowPath); root[rowPath.slice(1)] = row; return { success: true }; },
    remove: (_table, rowPath) => { delete root[rowPath.slice(1)]; return { success: true }; },
  };
  const adapter = createIndustryHistoryRows(database, "npcRuntimeState");
  assert.deepEqual(adapter.read("npcRuntimeState", COLLECTION_PATH).data, { one: { totalID: "one", jobs: 1 } });
  assert.equal(enumerations, 1);
  assert.equal(adapter.write("npcRuntimeState", COLLECTION_PATH + "/two", { totalID: "two", jobs: 2 }).success, true);
  assert.equal(writes[0], "/" + ROW_PREFIX + "two");
  assert.equal(adapter.read("npcRuntimeState", COLLECTION_PATH + "/two").data.jobs, 2);
  adapter.remove("npcRuntimeState", COLLECTION_PATH + "/one");
  for (let i = 0; i < 100; i++) assert.equal(adapter.read("npcRuntimeState", COLLECTION_PATH).data.two.jobs, 2);
  assert.equal(enumerations, 1, "warm reads must not rescan unrelated NPC rows or the history");
  assert.equal(root.unrelated.value, 42);
  root = watched({ [ROW_PREFIX + "replacement"]: { totalID: "replacement", jobs: 3 } });
  assert.deepEqual(adapter.read("npcRuntimeState", COLLECTION_PATH).data,
    { replacement: { totalID: "replacement", jobs: 3 } });
  assert.equal(enumerations, 2, "whole-table replacement invalidates the derived index");
  assert.equal(adapter.remove("npcRuntimeState", COLLECTION_PATH).success, true);
  assert.deepEqual(adapter.read("npcRuntimeState", COLLECTION_PATH).data, {});
  assert.equal(Object.hasOwn(root, ROW_PREFIX + "replacement"), false);
});

test("a refused write or removal does not publish a successful virtual row mutation", () => {
  const row = { totalID: "one", jobs: 1 };
  const root = { [ROW_PREFIX + "one"]: row };
  const adapter = createIndustryHistoryRows({ read: () => ({ success: true, data: root }),
    write: () => ({ success: false }), remove: () => ({ success: false }) }, "npcRuntimeState");
  assert.equal(adapter.read("npcRuntimeState", COLLECTION_PATH).data.one.jobs, 1);
  assert.equal(adapter.write("npcRuntimeState", COLLECTION_PATH + "/one", { totalID: "one", jobs: 9 }).success, false);
  assert.equal(adapter.remove("npcRuntimeState", COLLECTION_PATH + "/one").success, false);
  assert.equal(adapter.read("npcRuntimeState", COLLECTION_PATH).data.one.jobs, 1);
});
