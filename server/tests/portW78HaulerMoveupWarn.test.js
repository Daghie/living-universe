"use strict";

// W78-10 (R31 29 Nov 02:03 post-port nit): the hauler move-up abandon warn was
// suppressed for a budget refusal only, not for a bounded PENDING, so a benign
// retry logged the scary "discarded exchange intent" line. A bounded PENDING is
// the retry the intent replay already handles; a real failure must still warn.
// The row compiles the shipped expressions themselves (checkpointAnswerPending
// and the warn lambda) with their closure state under test control.
//  RED on 0f647220e: the warn lambda asks checkpointBudget.isBudgetRefusal only,
//  which is false on a bounded PENDING, so the quiet case logged.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (...parts) =>
  fs.readFileSync(path.join(__dirname, "..", "src", ...parts), "utf8").replace(/\r\n/g, "\n");

function extract(source, pattern, what) {
  const match = source.match(pattern);
  assert.ok(match, `${what} is in livingUniverseRuntime.js`);
  return match[1];
}

test("W78-10: a bounded PENDING is quiet; a real failure still warns", () => {
  const src = read("space", "npc", "ambientTraffic", "livingUniverseRuntime.js");
  const predicateSource = extract(src,
    /const checkpointAnswerPending = port => ([\s\S]*?);\n/, "checkpointAnswerPending");
  const warnSource = extract(src,
    /warn: \(actor, reason\) => ([\s\S]*?),\n\s+moved: \(actor, intent\)/, "the hauler move-up warn");

  const lines = [];
  const log = { warn: message => lines.push(message) };
  let refusal = false;
  const budget = { isBudgetRefusal: () => refusal };
  const lastBoundedPending = new Map();
  const answerPending = new Function("checkpointBudget", "lastBoundedPending",
    `return port => (${predicateSource});`)(budget, lastBoundedPending);
  const warn = new Function("checkpointBudget", "checkpointAnswerPending", "log",
    `return (actor, reason) => (${warnSource});`)(budget, answerPending, log);
  const reason = "discarded exchange intent: pilot is travelling or has another custody owner";

  lastBoundedPending.set("haulerMoveup", true); // bounded PENDING: nothing saved, retry next pass
  warn({ actorID: "pilot" }, reason);
  assert.deepEqual(lines, [], "a bounded PENDING is not news");

  lastBoundedPending.delete("haulerMoveup"); // real refusal/failure
  warn({ actorID: "pilot" }, reason);
  assert.equal(lines.length, 1, "a real failure still warns");
  assert.match(lines[0], /Hauler move-up for pilot: discarded exchange intent/);

  refusal = true; // a budget refusal stays quiet (IPL A5)
  warn({ actorID: "pilot" }, reason);
  assert.equal(lines.length, 1, "a budget refusal stays quiet");
});
