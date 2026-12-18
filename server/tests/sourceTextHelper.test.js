"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { stripCommentsAndStrings } = require("./helpers/sourceText");

test("a banned word survives in code and disappears from a comment", () => {
  const stripped = stripCommentsAndStrings(
    "const a = foundation();\n// never reach for a foundation here\n",
  );
  assert.match(stripped, /foundation\(\)/);
  assert.equal((stripped.match(/foundation/g) || []).length, 1);
});

test("a block comment goes, and the code after it stays", () => {
  const stripped = stripCommentsAndStrings("/* substitute\n substitute */\nreal();\n");
  assert.doesNotMatch(stripped, /substitute/);
  assert.match(stripped, /real\(\)/);
});

test("string bodies are blanked and their quotes kept", () => {
  const stripped = stripCommentsAndStrings('const s = "grantItemsToOwner";\n');
  assert.doesNotMatch(stripped, /grantItemsToOwner/);
  assert.match(stripped, /const s = " *";/);
});

test("a comment marker inside a string does not start a comment", () => {
  const stripped = stripCommentsAndStrings('const url = "http://x"; real();\n');
  assert.match(stripped, /real\(\)/);
});

test("an escaped quote does not end the string early", () => {
  const stripped = stripCommentsAndStrings('const s = "a\\"substitute"; real();\n');
  assert.doesNotMatch(stripped, /substitute/);
  assert.match(stripped, /real\(\)/);
});

test("a quote inside a comment does not open a string", () => {
  const stripped = stripCommentsAndStrings("// it's fine\nreal();\n");
  assert.match(stripped, /real\(\)/);
});

test("template literals are blanked too", () => {
  const stripped = stripCommentsAndStrings("const s = `substitute ${x}`;\nreal();\n");
  assert.doesNotMatch(stripped, /substitute/);
  assert.match(stripped, /real\(\)/);
});

// Offsets reported against the stripped text have to point at the same place in
// the file, or a failure names the wrong line.
test("line count and length are preserved", () => {
  const source = '// one\nconst s = "two";\n/* three\n four */\nreal();\n';
  const stripped = stripCommentsAndStrings(source);
  assert.equal(stripped.length, source.length);
  assert.equal(stripped.split("\n").length, source.split("\n").length);
});
