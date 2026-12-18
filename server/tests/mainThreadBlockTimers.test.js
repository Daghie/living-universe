"use strict";

// N1 (15 Dec 2026): 24 playerCorporations timers were not wrapped, so a corp timer holding the thread for 30 s
// could not be named. Row T1: every timer created in _secondary/playerCorporations is wrapped with the ledger's
// wrapTimer on the line that creates it (an unwrapped one is a freeze nobody can name).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const corpRoot = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");

function listJs(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listJs(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });
}

// An injected `setTimer(` (a dependency with a wrapped default) is not a timer by itself: its file must wrap
// the default (a wrapTimer( in the file); the planner/industry worker, which call setTimer with the wrap inline,
// are held to the same-line rule by the first check. Allowlist (file -> reason) for files with no wrapped default.
const SETTIMER_ALLOW = {
  "playerCorpWalletCap.js": "setTimer is injected by tests only; no production caller passes it, so no timer exists in production",
};

test("T1: every setTimeout/setInterval in playerCorporations is wrapped in the same statement", () => {
  const unwrapped = [];
  let timers = 0;
  for (const file of listJs(corpRoot)) {
    const text = fs.readFileSync(file, "utf8");
    const rel = path.relative(corpRoot, file);
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      const code = line.replace(/\/\/.*$/, "");
      const raw = /\b(setTimeout|setInterval)\(/.test(code);
      const injected = !raw && /\bsetTimer\(/.test(code);
      if (!raw && !injected) return;
      timers += 1;
      if (/wrapTimer\(/.test(code)) return;
      if (injected && (SETTIMER_ALLOW[path.basename(file)] || /wrapTimer\(/.test(text))) return;
      unwrapped.push(`${rel}:${index + 1}`);
    });
  }
  assert.ok(timers >= 26, `found ${timers} timers (pinned: at least 26)`);
  assert.deepEqual(unwrapped, []);
});

test("T2: the two refresher timers (planner, industry worker) wrap the callback on the creating line", () => {
  for (const [file, label] of [["planner/planningRuntime.js", "playerCorp.planningRuntime"], ["jobs/industryWorker.js", "playerCorp.industryWorker"]]) {
    const text = fs.readFileSync(path.join(corpRoot, file), "utf8");
    assert.match(text, new RegExp(`setTimer\\(\\s*(?:require\\([^)]*\\)|mainThreadBlockLedger)\\.wrapTimer\\("${label.replace(".", "\\.")}"`), `${file} wraps ${label}`);
  }
});
