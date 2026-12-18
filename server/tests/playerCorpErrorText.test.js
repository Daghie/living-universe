"use strict";

require("./helpers/testEnv")();

// The text of an eve.js refusal in corp logs (surplus sales 'not sold: ...', job quotes): a market UserError 'CustomInfo' carries
// its words under 'info'; the log said only 'CustomInfo' (x7 on the .6/.7 boots). Red on 222067d3b: errorText answered 'CustomInfo'.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const { errorText } = require(path.join(src, "_secondary", "playerCorporations", "jobs", "industryWorker"));
const { throwWrappedUserError } = require(path.join(src, "common", "machoErrors"));

function thrown(fn) {
  try { fn(); } catch (error) { return error; }
  throw new Error("nothing was thrown");
}

test("a market UserError 'CustomInfo' is logged with its info text, not its key", () => {
  const error = thrown(() => throwWrappedUserError("CustomInfo", { info: "Market order range 5 is not supported." }));
  assert.equal(errorText(error), "Market order range 5 is not supported.");
});

test("the info text is capped at 200 characters; a CustomNotify still shows its notify text; an error with neither keeps its message", () => {
  const long = thrown(() => throwWrappedUserError("CustomInfo", { info: "x".repeat(500) }));
  assert.equal(errorText(long).length, 200);
  const notify = thrown(() => throwWrappedUserError("CustomNotify", { notify: "Not enough ISK." }));
  assert.equal(errorText(notify), "Not enough ISK.");
  assert.equal(errorText(new Error("plain failure")), "plain failure");
  assert.equal(errorText(null), "unknown error");
});

test("named validation errors still win over an info text (the facility refusals read them)", () => {
  const entry = { type: "list", items: [{ type: "list", items: [{ args: { type: "dict", entries: [["name", "FACILITY_DISTANCE"]] } }] }] };
  const error = thrown(() => throwWrappedUserError("IndustryValidationError", { info: "some words", errors: entry }));
  assert.equal(errorText(error), "IndustryValidationError: FACILITY_DISTANCE");
});
