"use strict";

// The no-undef lint (tools/lint-no-undef.js) over server/src: a name nothing declares is a ReferenceError in the one
// path that reaches it. The first run found two in wormholeMgrService.js (the family-estate jump hook: an
// out-of-scope const and a missing logger in a catch block); the owner does not maintain that feature, so they are
// allow-listed in the tool with the reason. The fast lane keeps every other name declared and the list honest.

const test = require("node:test");
const assert = require("node:assert/strict");
const { lint, lintText, DEFAULT_TARGETS } = require("../../tools/lint-no-undef");

// b29 tidy: a missing eslint FAILS this file (it used to skip, so a lane without the dev dependency passed green while
// the lint never ran; the separate CI step that failed with exit 2 is gone, the fast lane is the only runner).
let available = true;
try { require("eslint"); } catch (_error) { available = false; }
const skip = false;

test("eslint is installed, so the no-undef lint can run (npm install in the repo root)", () => {
  assert.equal(available, true, "eslint is not installed: run `npm ci` in the repo root; the no-undef lint cannot run without it");
});

test("the rule catches an undefined name, an out-of-scope const and a missing logger", { skip }, async () => {
  const result = await lintText([
    "\"use strict\";",
    "function jump() {",
    "  try { const commitNowMs = Date.now(); void commitNowMs; } catch (_e) { /* */ }",
    "  try { return { nowMs: commitNowMs }; } catch (error) { log.warn(error.message); }",
    "  return process.version + Buffer.from(\"\").length + new Map().size + structuredClone(1) + require(\"path\").sep;",
    "}",
    "module.exports = { jump };",
  ].join("\n"));
  assert.deepEqual(result.hits.map(hit => hit.message.match(/'(.+?)'/)[1]).sort(), ["commitNowMs", "log"],
    "node and ES globals are known; the two undeclared names are reported");
});

test("an allow-listed hit is not reported, and the list names its reason", { skip }, async () => {
  const { ALLOWED_HITS } = require("../../tools/lint-no-undef");
  for (const [key, entry] of Object.entries(ALLOWED_HITS)) {
    assert.match(entry.reason, /\S{10}/, `${key} needs a reason`);
    assert.ok(Number.isInteger(entry.count) && entry.count >= 1, `${key} needs an exact hit count`);
  }
  assert.ok(Object.keys(ALLOWED_HITS).every(key => key.startsWith("server/src/")));
});

test("server/src declares every name it uses", { skip, timeout: 180_000 }, async () => {
  const result = await lint(DEFAULT_TARGETS);
  assert.ok(result.files > 1000, `linted ${result.files} files`);
  assert.deepEqual(result.hits.map(hit => `${hit.file}:${hit.line} ${hit.message}`), []);
  assert.deepEqual(result.stale, [], "an allow-list entry that is no longer a hit must be removed");
});

// b29 first pass: the allow-list is exact. It silences the counted occurrences only, never every use of the name.
test("allow-list: the counted hits pass, a further use of the same name in the file is reported, a missing one is stale", { skip }, () => {
  const { applyAllowList } = require("../../tools/lint-no-undef");
  const hit = (line, name = "log") => ({ file: "server/src/x.js", line, column: 1, message: `'${name}' is not defined.` });
  const list = { "server/src/x.js:log": { count: 1, reason: "family estate hook - not maintained" } };
  assert.deepEqual(applyAllowList([hit(10)], true, list), { hits: [], stale: [], allowed: 1 });
  const more = applyAllowList([hit(40), hit(10)], true, list);
  assert.deepEqual(more.hits.map(row => row.line), [40], "the later use is a new hit");
  assert.deepEqual(applyAllowList([hit(10, "other")], true, list).stale, ["server/src/x.js:log"], "no log hit left: the entry is stale");
  assert.deepEqual(applyAllowList([], false, list).stale, [], "a partial run cannot call an entry stale");
});

test("inline eslint-disable and global comments cannot silence the rule", { skip }, async () => {
  const result = await lintText([
    "\"use strict\";",
    "/* eslint-disable no-undef */",
    "const a = hiddenOne;",
    "// eslint-disable-next-line no-undef",
    "const b = hiddenTwo;",
    "/* global hiddenThree */",
    "const c = hiddenThree;",
    "module.exports = { a, b, c };",
  ].join("\n"));
  assert.deepEqual(result.hits.map(hit => hit.message.match(/'(.+?)'/)[1]).sort(), ["hiddenOne", "hiddenThree", "hiddenTwo"]);
});
