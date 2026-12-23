"use strict";

// C50 F5: the "row-scoped fence: the budgeted diff of the other rows has been open" line is said once per 10 s per table.
const test = require("node:test");
const assert = require("node:assert/strict");
const { scratchStore, run } = require("./helpers/c50RockRowRun");

test("50 fences on each of 2 tables = one line each; the next line after 10 s names the 49 held back", { timeout: 240000 }, async t => {
  const r = await run(t, scratchStore(t, { typed: false }), "warn", { EVEJS_SCOPED_BACKLOG_WARN_MS: "0",
    EVEJS_BUDGETED_DIFF_SLICE_BYTES: "1", EVEJS_BUDGETED_DIFF_SLICE_MS: "0", EVEJS_BUDGETED_DIFF_MAX_TURNS: "100000" });
  assert.deepEqual(r.open, [true, true], "both background diffs are open");
  assert.equal(r.scoped, 102, "every fence was row-scoped");
  const [before, after] = r.output.split("C50-WARN-MARK");
  for (const table of ["miningRuntimeState", "livingCorporationStock"]) {
    const lines = text => text.split("\n").filter(line => line.includes(`row-scoped fence on ${table}:`));
    assert.equal(lines(before).length, 1, `${table}: one line for 50 fences, got ${lines(before).length}`);
    assert.equal(lines(after).length, 1, `${table}: one more line after 10 s`);
    assert.match(lines(after)[0], /, 49 more fences since the last line/);
  }
});
