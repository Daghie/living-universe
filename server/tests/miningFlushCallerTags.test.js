"use strict";
// Blocker 12 (coord/R26 diag): every synchronous flush in the mining services names its caller, so the slow-fence warning
// ('sync fence on <table> blocked the game thread ... caller=<name>') says WHO blocks. Source-level row: an untagged
// repo.flushTableSync( in these files is red (bite: the parent commit has 7 untagged sites).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const dir = path.join(__dirname, "../src/services/mining");
const files = ["miningRuntimeState.js", "miningCargoCommits.js", "miningCustodyStore.js", "miningLedgerState.js"];

test("every repo.flushTableSync call in the mining services passes a caller tag", () => {
  let sites = 0;
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    for (const match of text.matchAll(/repo\.flushTableSync\(([^;]*?)\)/g)) {
      sites += 1;
      assert.match(match[1], /caller:\s*"mining\.[A-Za-z]+"/, `${file}: untagged flushTableSync(${match[1]})`);
    }
  }
  assert.equal(sites, 11, "pinned count: a new sync flush site must be tagged and added here (port 261130.2: stock removed one mining flush site under the group-save model, 7 -> 6; #715 paid mining adds four tagged sites in miningCargoCommits.js, 6 -> 10; go1q 77b splits the cargo commit fence into a tagged player + a tagged non-player call, 10 -> 11; every remaining site is tagged)");
});
