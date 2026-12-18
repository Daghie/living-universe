"use strict";

require("./helpers/testEnv")();

// Playtest 6 item 15: the "would answer the call" list shows each pilot's REAL CURRENT distance to the op's
// gathering point (the staging system), and the call's range check uses that same place. A miner docked in the
// owner's station (staging) with a home 5 jumps away reads "In System" (jumps 0), not "5 jumps".
// RED on 27107ea6d: eligibility + jumps read the member's HOME system, so rows 1-3 fail.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildOps, member, SYSTEM_ID, CORP_ID, CEO_ID } = require("./helpers/playerCorp/opsHarness");

const STATION = 60003760;
// A straight chain of gates: SYSTEM_ID +/- n is n jumps from SYSTEM_ID.
const neighbours = (id) => (id >= SYSTEM_ID - 20 && id <= SYSTEM_ID + 20 ? [id - 1, id + 1] : []);

function previewOf(pilots, movers, jumpRange) {
  const roster = pilots.map(([id, name, homeOffset]) => {
    const row = member(id, name);
    row.homeSystemID = SYSTEM_ID + homeOffset;
    return row;
  });
  const flights = movers ? {
    get: (characterID) => (movers[characterID] === undefined ? null
      : { characterID, currentSystemID: SYSTEM_ID + movers[characterID], stationID: STATION, phase: "docked" }),
  } : null;
  const harness = buildOps({ roster, neighbours, ...(flights ? { corpFlights: flights, flightsEnabled: () => true } : {}) });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange });
  assert.equal(created.success, true, created.errorMsg);
  const described = harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID });
  const op = described.data.ops.find((entry) => entry.opID === created.data.op.opID);
  return op.preview;
}
const byName = (list, name) => list.find((entry) => entry.name === name);

test("a pilot docked in the staging system shows In System (0 jumps) though its home is 5 jumps away", () => {
  const preview = previewOf([[90000010, "Docked Miner", 5]], { 90000010: 0 }, 5);
  const entry = byName(preview.attending, "Docked Miner");
  assert.ok(entry, "attends");
  assert.equal(entry.jumps, 0);
  assert.equal(entry.inSystem, true);
});

test("a pilot N jumps from staging by flight shows N, whatever its home", () => {
  const preview = previewOf([[90000010, "Far Pilot", 0], [90000011, "Other Pilot", -4]], { 90000010: 3, 90000011: -2 }, 5);
  assert.equal(byName(preview.attending, "Far Pilot").jumps, 3, "home is in system, the pilot stands 3 away");
  assert.equal(byName(preview.attending, "Other Pilot").jumps, 2);
  assert.equal(byName(preview.attending, "Far Pilot").inSystem, false);
});

test("range: standing in range OR living in range admits; each shows where it really is; both far is refused", () => {
  const preview = previewOf([[90000010, "Task Away", 0], [90000011, "Local Pilot", 9], [90000012, "Lost Far", 15], [90000013, "Way Out", 0]],
    { 90000010: 8, 90000011: 1, 90000012: 15, 90000013: 14 }, 5);
  assert.equal(byName(preview.attending, "Task Away").jumps, 8, "home near, on a task 8 away: still drafted, shows 8");
  assert.equal(byName(preview.attending, "Local Pilot").jumps, 1, "home far but standing near: admitted, shows 1");
  assert.equal(byName(preview.attending, "Way Out").jumps, null, "beyond any call range: null, the client says far away");
  assert.equal(byName(preview.attending, "Lost Far"), undefined);
  assert.match(byName(preview.refused, "Lost Far").reason, /more than 5 jumps away/);
});

test("without a flight the home system is the place (unchanged)", () => {
  const withoutHandle = previewOf([[90000010, "Home Pilot", 4]], null, 5);
  assert.equal(byName(withoutHandle.attending, "Home Pilot").jumps, 4);
  const noMover = previewOf([[90000010, "Home Pilot", 4]], {}, 5);
  assert.equal(byName(noMover.attending, "Home Pilot").jumps, 4);
});
