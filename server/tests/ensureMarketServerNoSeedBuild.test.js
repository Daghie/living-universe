"use strict";

// Script check (a PowerShell launcher cannot run in a unit test): with NO market file the launcher installs the
// LU Standard Market (sealed file, hash-checked) and never builds a generated seed; an existing file is never replaced.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const text = fs.readFileSync(path.join(__dirname, "../../tools/ServerStack/EnsureMarketServer.ps1"), "utf8").replace(/\r\n/g, "\n");
const block = (() => {
  const start = text.indexOf("if (-not (Test-Path -LiteralPath $script:MarketDatabase -PathType Leaf)) {");
  assert.ok(start >= 0, "the no-market-file branch exists");
  const end = text.indexOf("\n}\n", start);
  return text.slice(start, end + 3);
})();

test("no market file: the LU Standard Market is copied in after a SHA256 check; nothing is built", () => {
  assert.match(text, /\$script:StandardMarketFolder = Join-Path \$script:MarketRoot "standard-market"/);
  assert.equal((text.match(/standard-market/g) || []).length, 2, "the folder name is written once (plus its comment)");
  assert.match(block, /Join-Path \$script:StandardMarketFolder "market\.sqlite"/);
  assert.match(block, /SHA256SUMS/);
  assert.match(block, /Get-FileHash[^\n]*SHA256/);
  assert.match(block, /Copy-Item -LiteralPath \$sealed -Destination \$partial/);
  assert.match(block, /Get-FileHash -LiteralPath \$partial/, "the COPY is hashed");
  assert.match(block, /Move-Item -LiteralPath \$partial -Destination \$script:MarketDatabase/);
  assert.doesNotMatch(block, /Copy-Item[^\n]*-Destination \$script:MarketDatabase/, "never copied straight onto the final path");
  assert.match(block, /throw "No market database and no LU Standard Market file/, "no sealed file: stop, never build");
  assert.doesNotMatch(text, /BuildMarketSeed|MarketSeedLauncher|Invoke-BatchFile -Path \$script:MarketSeed|jita/i);
  assert.doesNotMatch(text, /removeStarterMarketCopy|StarterCopyRemover/);
});

test("an existing market file is never replaced: the only copy into the market database sits in the missing-file branch", () => {
  const moves = [...text.matchAll(/Move-Item[^\n]*-Destination \$script:MarketDatabase/g)];
  assert.equal(moves.length, 1);
  assert.ok(block.includes(moves[0][0]));
  assert.doesNotMatch(text, /Copy-Item[^\n]*\$script:MarketDatabase/);
});
