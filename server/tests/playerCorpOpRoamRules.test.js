"use strict";

require("./helpers/testEnv")();

// Roam rules: who watches a recall mid-jump, and when an on-grid stop burns ammo.

const assert = require("node:assert/strict");
const test = require("node:test");

const { CORP_ID, MINUTE, SYSTEM_ID, advanceTo, buildOps, finish, member } = require("./helpers/playerCorp/opsHarness");

const ROSTER = [member(90000010, "Pilot Ten"), member(90000011, "Pilot Eleven")];

function roamHarness(extra = {}) {
  const harness = buildOps({
    roster: ROSTER,
    neighbours: (systemID) => [systemID + 1, systemID - 1],
    systemExists: () => true,
    ...extra,
  });
  const created = harness.ops.create({ ...harness.base, type: "roam", stagingSystemID: SYSTEM_ID, roamLength: 3, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  harness.ops.callOp({ ...harness.base, opID });
  harness.clock.nowMs += 2 * MINUTE;
  harness.ops.advanceOp(CORP_ID, opID, harness.clock.nowMs);
  return { harness, opID };
}

// Moves the roam on a minute at a time until `done(route)`.
function stepUntil(harness, opID, done) {
  for (let guard = 0; guard < 120; guard += 1) {
    const route = harness.ops.getOp(CORP_ID, opID).route;
    if (done(route)) return route;
    advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  }
  throw new Error("the roam never reached the wanted phase");
}

test("a recall mid-jump is watched by a player in the system being left or the one jumped into", () => {
  for (const [which, expected] of [["left", true], ["destination", true], ["neither", false]]) {
    const asked = [];
    let leaving = 0;
    let arriving = 0;
    const { harness, opID } = roamHarness({
      watchedBy: (corporationID, systemID) => {
        asked.push(systemID);
        return (which === "left" && systemID === leaving) || (which === "destination" && systemID === arriving);
      },
    });
    const route = stepUntil(harness, opID, (entry) => entry.phase === "jump" && entry.index === 1);
    leaving = route.systemIDs[0];
    arriving = route.systemIDs[1];
    const recalled = harness.ops.recall({ ...harness.base, opID });
    assert.equal(recalled.success, true, recalled.errorMsg);
    assert.equal(finish(harness, opID).data.report.watched, expected, `a player in the system ${which}`);
    if (!expected) assert.ok(asked.includes(leaving) && asked.includes(arriving), "both ends of the jump were asked");
  }
});

test("an on-grid roam stop burns ammo only where the fleet killed something", () => {
  const units = [];
  const { harness, opID } = roamHarness({ ammo: ({ unit, replayOnly }) => {
    if (!replayOnly) units.push(unit);
    return { loads: 2, missing: 0 };
  } });
  // Stop 0: the squads are on grid but nothing dies.
  harness.ops.creditLiveCombat(CORP_ID, opID, { kills: [], text: "Fought on grid" });
  stepUntil(harness, opID, (route) => route.phase === "dwell" && route.index === 1);
  assert.deepEqual(units, [], "stop 0 was resolved with nothing fought");
  // Stop 1: a rat dies on grid.
  harness.ops.creditLiveCombat(CORP_ID, opID, {
    kills: [{ name: "Rat", typeID: 1, hullSize: "frigate", bounty: 1000, killerCharacterID: 90000010 }],
    text: "Fought on grid",
  });
  stepUntil(harness, opID, (route) => route.phase === "dwell" && route.index === 2);
  assert.deepEqual(units, ["stop:1"]);
});
