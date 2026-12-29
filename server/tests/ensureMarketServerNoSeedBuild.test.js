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

test("a failed market start does not blame missing Rust, and a plain console gets no colour codes", () => {
  const bat = fs.readFileSync(path.join(__dirname, "../../StartServer.bat"), "utf8").replace(/\r\n/g, "\n");
  const failed = bat.slice(bat.indexOf("market startup failed with code"), bat.indexOf("\n:EnsureServerDependencies"));
  assert.match(failed, /The reason is in the lines above or in the market window\./);
  assert.match(failed, /Only if it says that Rust, cargo or the C\+\+ tools are missing:\n {2}echo {7}run tools\\InstallRustForMarket\.bat once/);
  assert.doesNotMatch(bat, /First launch requires/);
  const probe = text.indexOf('& node $script:DevTerminal probe | Out-Null\nif ($LASTEXITCODE -ne 0) { $env:NO_COLOR = "1" }\n');
  assert.ok(probe > 0 && probe < text.indexOf('tab --title "LU Market"'), "set before the market is started");
});

test("an existing market file is never replaced: the only copy into the market database sits in the missing-file branch", () => {
  const moves = [...text.matchAll(/Move-Item[^\n]*-Destination \$script:MarketDatabase/g)];
  assert.equal(moves.length, 1);
  assert.ok(block.includes(moves[0][0]));
  assert.doesNotMatch(text, /Copy-Item[^\n]*\$script:MarketDatabase/);
});

test("a market that never started or stopped is told at once; a slow one is waited for", () => {
  assert.match(text, /\$appearSeconds = 30\n/);
  assert.match(text, /\} elseif \(\$marketSeenRunning\) \{\s*throw "The market service stopped during startup\. If you closed or stopped it, just start again/);
  // Only a process that is new since the launch counts: an old market still closing is not ours.
  assert.ok(text.indexOf("$marketIdsBefore = @(Get-Process") >= 0);
  assert.ok(text.indexOf("$marketIdsBefore = @(Get-Process") < text.indexOf('tab --title "LU Market"'), "ids are noted before the launch");
  assert.match(text, /Where-Object \{ \$marketIdsBefore -notcontains \$_\.Id \}\)\.Count -gt 0\) \{\s*\$marketSeenRunning = \$true/);
  assert.equal([...text.matchAll(/\$marketSeenRunning = \$true/g)].length, 1);
  assert.match(text, /did not become ready within \$StartupTimeoutSeconds seconds\. The LU Market tab shows why\./);
  assert.match(text, /\} elseif \(\$waited -ge \$appearSeconds\) \{\s*throw "The market service did not start[^"]*LU Market tab/);
  assert.ok(text.indexOf("if ($marketRunning) {") < text.indexOf("$waited -ge $appearSeconds"), "a running process is never cut off");
  assert.match(text, /\$waited -ge 15\)[\s\S]*LU Market tab shows why it waits and how long/);
});
