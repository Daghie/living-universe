"use strict";
require("./helpers/testEnv")();
// b24: the one gate for test-only environment variables (source checkout only, one WARN when refused).
const test = require("node:test");
const assert = require("node:assert/strict");
const { readTestOnlyEnv, isSourceCheckout, integerIn } = require("../src/_secondary/testOnlyEnv");

const NAME = "EVEJS_EXAMPLE_TEST_ONLY";
const read = (env, exists, lines) => readTestOnlyEnv(NAME, { env, exists: () => exists, warn: m => lines.push(m),
  parse: integerIn(1, 100), describe: "a whole number 1-100" });

test("unset or empty: null, nothing logged", () => {
  const lines = [];
  assert.equal(read({}, true, lines), null);
  assert.equal(read({ [NAME]: "" }, true, lines), null);
  assert.deepEqual(lines, []);
});
test("invalid: refused with one WARN naming the accepted form", () => {
  for (const bad of ["0", "101", "2.5", "x", "-1"]) {
    const lines = [];
    assert.equal(read({ [NAME]: bad }, true, lines), null, bad);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /refused: a whole number 1-100 is required/);
  }
});
test("an install (no .git at the repository root): refused with one WARN", () => {
  const lines = [];
  assert.equal(read({ [NAME]: "20" }, false, lines), null);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /refused: test-only, honoured in a source checkout, not in an install/);
});
test("a source checkout: honoured, one TEST ONLY line", () => {
  const lines = [];
  assert.equal(read({ [NAME]: "20" }, true, lines), 20);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /TEST ONLY/);
});
test("a parse that throws counts as invalid", () => {
  const lines = [];
  assert.equal(readTestOnlyEnv(NAME, { env: { [NAME]: "1" }, exists: () => true, warn: m => lines.push(m),
    parse: () => { throw new Error("boom"); } }), null);
  assert.match(lines[0], /refused/);
});
test("this tree is a source checkout (the real .git probe)", () => {
  assert.equal(isSourceCheckout(), true);
});

// Review H1: only a real checkout counts.
const fsp = require("node:fs"), os = require("node:os"), pathMod = require("node:path");
function tempRoot(setup) {
  const root = fsp.mkdtempSync(pathMod.join(os.tmpdir(), "testonlyenv-"));
  setup(root);
  return root;
}
test("H1 a bogus .git file is refused", () => {
  const root = tempRoot(r => fsp.writeFileSync(pathMod.join(r, ".git"), "not a checkout\n"));
  try { assert.equal(isSourceCheckout({ root }), false); } finally { fsp.rmSync(root, { recursive: true, force: true }); }
});
test("H1 a .git file whose gitdir target is missing or has no HEAD is refused", () => {
  const root = tempRoot(r => { fsp.mkdirSync(pathMod.join(r, "gd")); fsp.writeFileSync(pathMod.join(r, ".git"), "gitdir: gd\n"); });
  const gone = tempRoot(r => fsp.writeFileSync(pathMod.join(r, ".git"), "gitdir: /nonexistent/x\n"));
  try { assert.equal(isSourceCheckout({ root }), false); assert.equal(isSourceCheckout({ root: gone }), false); }
  finally { fsp.rmSync(root, { recursive: true, force: true }); fsp.rmSync(gone, { recursive: true, force: true }); }
});
test("H1 a worktree .git file whose gitdir target holds HEAD is honoured (relative and absolute)", () => {
  const rel = tempRoot(r => { fsp.mkdirSync(pathMod.join(r, "gd")); fsp.writeFileSync(pathMod.join(r, "gd", "HEAD"), "ref: refs/heads/x\n");
    fsp.writeFileSync(pathMod.join(r, ".git"), "gitdir: gd\n"); });
  const abs = tempRoot(r => { fsp.mkdirSync(pathMod.join(r, "gd")); fsp.writeFileSync(pathMod.join(r, "gd", "HEAD"), "x\n");
    fsp.writeFileSync(pathMod.join(r, ".git"), "gitdir: " + pathMod.join(r, "gd") + "\n"); });
  try { assert.equal(isSourceCheckout({ root: rel }), true); assert.equal(isSourceCheckout({ root: abs }), true); }
  finally { fsp.rmSync(rel, { recursive: true, force: true }); fsp.rmSync(abs, { recursive: true, force: true }); }
});
test("H1 a .git directory without HEAD is refused; with HEAD it is honoured", () => {
  const empty = tempRoot(r => fsp.mkdirSync(pathMod.join(r, ".git")));
  const clone = tempRoot(r => { fsp.mkdirSync(pathMod.join(r, ".git")); fsp.writeFileSync(pathMod.join(r, ".git", "HEAD"), "x\n"); });
  try { assert.equal(isSourceCheckout({ root: empty }), false); assert.equal(isSourceCheckout({ root: clone }), true); }
  finally { fsp.rmSync(empty, { recursive: true, force: true }); fsp.rmSync(clone, { recursive: true, force: true }); }
});
test("H1 readTestOnlyEnv uses the real probe: a bogus .git refuses the variable", () => {
  const root = tempRoot(r => fsp.writeFileSync(pathMod.join(r, ".git"), "bogus"));
  const lines = [];
  try {
    assert.equal(readTestOnlyEnv(NAME, { env: { [NAME]: "5" }, root, warn: m => lines.push(m), parse: integerIn(1, 100) }), null);
    assert.match(lines[0], /refused: test-only/);
  } finally { fsp.rmSync(root, { recursive: true, force: true }); }
});
