"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  createLargeJsonArrayTableReader,
} = require("../src/services/_secondary/largeJsonArrayTableReader");

function withFixture(value, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-large-json-"));
  const filePath = path.join(root, "data.json");
  try {
    fs.writeFileSync(filePath, value);
    return run(filePath);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("streams a final top-level object array without changing its JSON shape", () => {
  const expected = {
    source: { provider: "fixture", label: "Καλημέρα" },
    count: 3,
    celestials: [
      { itemID: 1, name: "brace } and escaped quote \\\"", position: { x: 1, y: 2 } },
      { itemID: 2, tags: ["a", "b"], enabled: true },
      { itemID: 3, note: "x".repeat(70 * 1024) },
    ],
  };
  const serialized = JSON.stringify(expected, null, 2);
  withFixture(serialized, (filePath) => {
    const reader = createLargeJsonArrayTableReader({ fs });
    const result = reader.read(filePath, "celestials", { chunkBytes: 64 * 1024 });
    assert.equal(result.bytes, Buffer.byteLength(serialized));
    assert.deepEqual(result.data, expected);
  });
});

test("fails closed on count drift, trailing members, and truncated rows", () => {
  const reader = createLargeJsonArrayTableReader({ fs });
  for (const serialized of [
    JSON.stringify({ count: 2, celestials: [{ itemID: 1 }] }),
    '{"count":1,"celestials":[{"itemID":1}],"later":true}',
    '{"count":1,"celestials":[{"itemID":1}',
  ]) {
    withFixture(serialized, (filePath) => {
      assert.throws(
        () => reader.read(filePath, "celestials"),
        (error) => error && error.code === "LARGE_JSON_ARRAY_READ_FAILED",
      );
    });
  }
});

test("rejects arrays that JSON.parse would refuse, whatever the chunk size", () => {
  const reader = createLargeJsonArrayTableReader({ fs });
  for (const body of [
    '[{"a":1},]',
    '[{"a":1}{"a":2}]',
    '[{"a":1} {"a":2}]',
    '[,{"a":1}]',
    '[{"a":1},,{"a":2}]',
    "[,]",
  ]) {
    for (const chunkBytes of [64 * 1024, 1024 * 1024]) {
      withFixture(`{"count":1,"celestials":${body}}`, (filePath) => {
        assert.throws(
          () => reader.read(filePath, "celestials", { chunkBytes }),
          (error) => error && error.code === "LARGE_JSON_ARRAY_READ_FAILED",
          body,
        );
      });
    }
  }
  // What it must still accept: empty, one row, whitespace around the commas.
  for (const [body, count] of [
    ["[]", 0], ["[ ]", 0], ['[{"a":1}]', 1], ['[ {"a":1} , {"a":2}\n]', 2],
  ]) {
    withFixture(`{"count":${count},"celestials":${body}}`, (filePath) => {
      assert.equal(reader.read(filePath, "celestials").data.celestials.length, count);
    });
  }
});

test("a comma split from its row by a chunk boundary is still read as one array", () => {
  const rows = Array.from({ length: 4000 }, (_, index) => ({ itemID: index, pad: "x".repeat(40) }));
  withFixture(JSON.stringify({ count: rows.length, celestials: rows }), (filePath) => {
    const reader = createLargeJsonArrayTableReader({ fs });
    const result = reader.read(filePath, "celestials", { chunkBytes: 64 * 1024 });
    assert.equal(result.data.celestials.length, rows.length);
  });
});

test("requires explicit dependencies and a named array", () => {
  assert.throws(() => createLargeJsonArrayTableReader({}), /fs dependency/);
  const reader = createLargeJsonArrayTableReader({ fs });
  assert.throws(() => reader.read("unused", ""), /array key/);
});
