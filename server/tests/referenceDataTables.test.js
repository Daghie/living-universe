"use strict";

// `available` answers one question -- "is there reference data at all" -- and for
// a while it was asked as though it answered a second one.
//
// On 2026-09-08 eight cases in manufacturerResearchSkillPolicy.test.js failed on
// a tree whose static tables predate `researchFieldAuthority`. The data directory
// had `itemTypes`, so `linkReferenceData().available` said yes, so the cases ran,
// and the runtime logged RESEARCH_FIELD_AUTHORITY_UNAVAILABLE before eight
// assertions failed on `0 !== 30`. A directory missing everything skips cleanly;
// a partial one fails, which is the wrong way round -- a stale data directory is
// an operator's cure, and a skip naming the table says so where a failing
// assertion does not.
//
// `requireTables` is the second question, asked per file. This proves the part
// that does not need a generated world: which of the tables a caller named are
// absent, and that a typo is an error rather than a permanent silent skip.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const referenceData = require("./helpers/referenceData");
const { missingTables } = referenceData._testing;

test("missingTables names only the tables the caller asked for", () => {
  const linked = ["itemTypes", "typeDogma", "skillTypes"];
  assert.deepEqual(missingTables(["itemTypes", "typeDogma"], linked), []);
  assert.deepEqual(
    missingTables(["itemTypes", "researchFieldAuthority", "industryBlueprints"], linked),
    ["researchFieldAuthority", "industryBlueprints"],
  );
});

// A misspelled table would otherwise be absent forever, and a file that skips
// forever is the failure this helper exists to replace rather than to reproduce.
test("missingTables refuses a table the helper never links", () => {
  assert.throws(
    () => missingTables(["itemTypes", "reserchFieldAuthority"], ["itemTypes"]),
    /reserchFieldAuthority/,
  );
});

test("every name in the REFERENCE_TABLES list is one missingTables accepts", () => {
  assert.deepEqual(missingTables([...referenceData.REFERENCE_TABLES], []),
    [...referenceData.REFERENCE_TABLES]);
});

// The real call, against whatever this tree has. Both answers are legitimate --
// a tree with the tables gets `false` and runs its cases, a tree without gets a
// reason that names the table -- and the one thing neither may be is a reason
// that leaves the operator guessing which table to regenerate.
test("requireTables answers false, or a reason naming the table it wants", () => {
  const answer = referenceData.requireTables(["researchFieldAuthority"]);
  if (answer === false) {
    assert.equal(referenceData.linkReferenceData().available, true);
    return;
  }
  assert.equal(typeof answer, "string");
  const state = referenceData.linkReferenceData();
  if (state.available) {
    assert.match(answer, /researchFieldAuthority/);
  }
});
