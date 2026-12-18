"use strict";

// R32 (strict-bar blind spot, 29 Nov): warnSlowWait logged once per table per 60 s, so a SECOND game-thread wait of >= 1,000 ms within the minute was not
// in the log (a 1,438 ms fence went unseen). Now every wait >= 1,000 ms prints; below 1 s the 60 s throttle stays. RED on 3034493c8 (the 2nd >= 1 s wait is silent).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const acorn = require("acorn");

function extracted(name) {
  const source = fs.readFileSync(path.join(__dirname, "../src/gameStore/persistenceWorker.js"), "utf8");
  const ast = acorn.parse(source, { ecmaVersion: "latest" });
  let found;
  (function scan(n) {
    if (!n || typeof n !== "object") return;
    if (n.type === "FunctionDeclaration" && n.id.name === name) found = source.slice(n.start, n.end);
    for (const value of Object.values(n)) {
      if (Array.isArray(value)) value.forEach(scan);
      else if (value && typeof value === "object" && value.type) scan(value);
    }
  })(ast);
  assert.ok(found, name); return found;
}
function harness() {
  const warnings = [];
  let wall = 1_000_000;
  const warn = vm.runInNewContext(extracted("warnSlowWait") + ";warnSlowWait", {
    SLOW_WAIT_WARN_MS: 500, SLOW_WAIT_WARN_EVERY_MS: 60000,
    slowWaitWarnedAt: new Map(), slowWaitCounts: new Map(), Date: { now: () => wall }, Map, Math,
    require: () => ({ warn: line => warnings.push(line) }),
    blockedThreadName: () => "the game thread", describeSaveQueue: () => "queue 0 batches", saveQueueNow: () => ({}), describeWaitedBatch: () => "",
  });
  return { warn, warnings, advance: ms => { wall += ms; } };
}

test("every game-thread wait >= 1,000 ms is logged: a second one within 60 s prints, and so does a third", () => {
  const h = harness();
  h.warn("npcRuntimeState", 1438, { timedOut: false }, "caller.a");
  h.advance(5000);
  h.warn("npcRuntimeState", 1201, { timedOut: false }, "caller.b");
  h.advance(5000);
  h.warn("npcRuntimeState", 1000, { timedOut: false });
  assert.equal(h.warnings.length, 3, h.warnings.join(" | "));
  assert.match(h.warnings[1], /blocked the game thread 1201 ms/);
  assert.match(h.warnings[1], /caller=caller\.b/);
});

test("below 1 s the 60 s throttle stays: 600 ms waits print once a minute, then again after it", () => {
  const h = harness();
  h.warn("t", 600); h.advance(1000); h.warn("t", 700); h.advance(1000); h.warn("t", 999);
  assert.equal(h.warnings.length, 1, "only the first of three sub-second waits in the minute");
  h.advance(60001); h.warn("t", 600);
  assert.equal(h.warnings.length, 2);
  const quiet = harness();
  quiet.warn("t", 500); quiet.warn("t", 100);
  assert.equal(quiet.warnings.length, 0, "<= 500 ms never prints");
});

test("a >= 1 s wait also restarts the throttle window for the sub-second ones (no double line right after it)", () => {
  const h = harness();
  h.warn("t", 1500); h.advance(1000); h.warn("t", 800);
  assert.equal(h.warnings.length, 1, "the 800 ms wait one second after a logged 1,500 ms wait stays throttled");
});
