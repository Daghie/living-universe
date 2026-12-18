"use strict";

// F2b (G1-B5 diag): haulerMoveup and miningRefits join the bounded budget ports (their npc table fences waited 1.1-1.2 s each on the game thread).
// A bounded PENDING answer is the same `false` a refused checkpoint already gives these two modules; their intents replay (see the behaviour rows
// that run alongside: haulerMoveupStock 'checkpoint N refusal replays the same exchange once after restart', multiRoleMiningRefits 'saved refit
// intent replays after stock committed but the actor checkpoint failed').
//  r6 both ports are bounded (RED on f0804daf6: only collections)
//  r7 the wiring: each port's runtime checkpoint goes through checkpointBudget.checkpoint(<port>) whose persist routes bounded ports to checkpointBounded
//  r8 haulerMoveup: every checkpoint answer false = pending with the intent kept (three sites), completed only after the second durable save
//  r9 miningRefits: every checkpoint answer != true = pending with the intent kept; the intent is deleted only between two durable saves
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { isBoundedPort, BOUNDED_PORTS } = require("../src/_secondary/checkpointBudgetPorts");
const read = (...parts) => fs.readFileSync(path.join(__dirname, "..", "src", ...parts), "utf8").replace(/\r\n/g, "\n");

test("r6: haulerMoveup and miningRefits are bounded budget ports", () => {
  for (const port of ["haulerMoveup", "miningRefits"]) assert.equal(isBoundedPort(port), true, port);
  assert.ok(BOUNDED_PORTS.includes("collections"));
});

test("r7: the runtime wiring sends both ports through the budget whose persist routes bounded ports to checkpointBounded", () => {
  const src = read("space", "npc", "ambientTraffic", "livingUniverseRuntime.js");
  assert.match(src, /if \(!require\("\.\.\/\.\.\/\.\.\/_secondary\/checkpointBudgetPorts"\)\.isBoundedPort\(port\)\) return persistStateDurably\(nowMs, port \? `budget\.\$\{port\}` : "budget"\);\r?\n\s+const result = checkpointBounded\(nowMs, `budget\.\$\{port\}`\);/);
  assert.match(src, /checkpoint: nowMs => \{ lastBoundedPending\.delete\("haulerMoveup"\); return checkpointBudget\.checkpoint\("haulerMoveup", nowMs\); \},/);
  assert.match(src, /checkpoint: now => checkpointBudget\.checkpoint\("miningRefits", now, \{ exempt: true \}\)/);
});

test("r8: haulerMoveup treats a false checkpoint as pending and keeps the intent until the second durable save", () => {
  const src = read("_secondary", "haulerMoveup.js");
  assert.match(src, /function checkpoint\(nowMs\) \{\n\s+try \{ return d\.checkpoint\(nowMs\) === true; \} catch \(_error\) \{ return false; \}/);
  assert.match(src, /if \(!checkpoint\(nowMs\)\) return pending\(actor, intent, "projection save refused"\);\n\s+delete actor\.haulerMoveupIntent;/);
  assert.match(src, /if \(!checkpoint\(nowMs\)\) \{\n\s+actor\.haulerMoveupIntent = intent;\n\s+d\.mark\(actor\);\n\s+return pending\(actor, intent, "completion save refused"\);/);
});

test("r9: miningRefits treats every non-true checkpoint as pending and deletes the intent only between two durable saves", () => {
  const src = read("_secondary", "multiRoleMiningRefits.js");
  assert.match(src, /if \(d\.checkpoint\(nowMs\) !== true\) return fail\("MINING_REFIT_PROJECTION_PENDING"\);\n\s+delete holder\.miningRefitIntent;/);
  assert.match(src, /if \(d\.checkpoint\(nowMs\) !== true\) \{\n\s+holder\.miningRefitIntent = intent;/);
  assert.match(src, /if \(d\.checkpoint\(nowMs\) !== true\) return fail\("MINING_REFIT_INTENT_PENDING"\);\n\s+return applyIntent\(holder, nowMs\);/);
});

test("W2: the runtime tells a bounded PENDING answer from a real refusal for haulerMoveup (tri-state wiring)", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime.js"), "utf8");
  assert.match(src, /lastBoundedPending\.set\(port, result\?\.success !== true && require\("\.\.\/\.\.\/\.\.\/_secondary\/persistencePending"\)\.isPending\(result\)\)/);
  assert.match(src, /checkpointPending: \(\) => checkpointAnswerPending\("haulerMoveup"\)/);
  assert.match(src, /const checkpointAnswerPending = port => checkpointBudget\.isBudgetRefusal\(port\) \|\| lastBoundedPending\.get\(port\) === true;/);
  const hm = fs.readFileSync(path.join(__dirname, "../src/_secondary/haulerMoveup.js"), "utf8");
  assert.match(hm, /return held\.uncommitted && !checkpointPending\(\)\n\s+\? abandon\(actor, intent, "intent save refused", nowMs\)/);
});
