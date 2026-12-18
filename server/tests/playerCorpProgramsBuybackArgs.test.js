"use strict";

// Risk #6 (issue 636): `/corpmember buyback on|off` and `<percent> optional` were accepted but
// ignored, and the reply claimed a state the corp never had. The buyback is always on and
// required (#485), so those arguments are refused with a clear message and change nothing.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { executeProgramsCommand, PROGRAMS_USAGE } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpProgramsCommand",
));

function fakePrograms() {
  const calls = [];
  return {
    calls,
    setBuyback(patch) {
      calls.push(patch);
      return { success: true, data: { buyback: { enabled: true, percent: patch.percent, mode: "required" }, breakEvenPercent: 0 } };
    },
  };
}
const run = (programs, args) => executeProgramsCommand("buyback", args, { programs, corporationID: 1, characterID: 2 });

test("buyback on|off is refused with the real rule and changes nothing", () => {
  for (const word of ["on", "off", "OFF"]) {
    const programs = fakePrograms();
    const result = run(programs, [word]);
    assert.equal(result.success, false, word);
    assert.match(result.message, /always on and required/, word);
    assert.deepEqual(programs.calls, [], `${word} must not reach setBuyback`);
  }
});

test("buyback <percent> optional is refused; <percent> and <percent> required are accepted", () => {
  const programs = fakePrograms();
  const refused = run(programs, ["85", "optional"]);
  assert.equal(refused.success, false);
  assert.match(refused.message, /always on and required/);
  assert.deepEqual(programs.calls, []);
  for (const args of [["85"], ["85", "required"]]) {
    const ok = run(programs, args);
    assert.equal(ok.success, true, args.join(" "));
    assert.match(ok.message, /^Buyback 85% required/);
  }
  assert.equal(programs.calls.length, 2);
  for (const call of programs.calls) {
    assert.equal(call.percent, 85);
    assert.equal("enabled" in call, false, "the command never sends a switch");
    assert.equal("mode" in call, false, "the command never sends a mode");
  }
});

test("the usage text no longer offers on|off or optional", () => {
  assert.doesNotMatch(PROGRAMS_USAGE, /buyback on\|off/);
  assert.doesNotMatch(PROGRAMS_USAGE, /optional/);
  assert.match(PROGRAMS_USAGE, /buyback <percent>/);
});
