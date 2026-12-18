"use strict";

require("./helpers/testEnv")();

// Item 87: the cargo-park guard both corp jobs read (lane A's module, D1 row).
// An op ID is a corp-serial STRING ("98000001-7"); cargoParkOf must keep it as
// the op row has it, or the trip record carries opID 0.
// RED on the old guard (7e232943e): Number(park.opID) || 0 turned it into 0.

const test = require("node:test");
const assert = require("node:assert/strict");

const guardModule = require("../src/_secondary/playerCorporations/jobs/cargoParkGuard");

test("a corp-serial string opID survives cargoParkOf (old Number() gave 0)", () => {
  guardModule.registerCargoParkGuard({
    isParked: () => ({ opID: "98000001-7", stationID: 60009999, officeID: 9001 }),
    onResume: () => {},
  });
  try {
    assert.deepEqual(guardModule.cargoParkOf(42, "700"), {
      opID: "98000001-7", stationID: 60009999, officeID: 9001,
    });
  } finally {
    guardModule.clearCargoParkGuard();
  }
});
