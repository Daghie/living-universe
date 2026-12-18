"use strict";

require("./helpers/testEnv")();

// /corpmember's developer shortcuts are refused unless
// playerCorpDevCommandsEnabled is on; everything else goes to the corp.

const test = require("node:test");
const assert = require("node:assert/strict");

const { isDevCommand } = require("../src/_secondary/playerCorporations/corpSlash");

test("the shortcuts that make members, ISK, applicants or ladders out of nothing are developer-only", () => {
  for (const text of ["add miner veteran", "add combat veteran hull Merlin", "ladder seed", "pay 1 100", "fund 1000",
    "lose 2129000001", "recruit pulse", "sim money on", "sim risk 2", "npcdebug 1", "haul 1 2 34 100", "drop 1 50 Tritanium"]) {
    assert.equal(isDevCommand(text), true, text);
  }
  for (const text of ["", "list", "ladder", "recruit", "recruit list", "sim", "op create mining here", "ship 2129000001", "tax 10"]) {
    assert.equal(isDevCommand(text), false, text);
  }
});
