"use strict";

require("./helpers/testEnv")();

// Item 87 lane D1, BC3 + BC2(i) (REVIEW-87-r3): the emergency draft. RED on
// an earlier dev build (the module does not exist there). The rows bite:
//   - the hold cuts NOW (the op's own hold op:<opID>, kind op) for drafted members only,
//   - the op claim lives on the flight; the journey owner is the member's corp
//     work owner; a docked member is assigned, a flying member diverted,
//   - op end diverts to the saved intent target (never returnHome) and clears
//     the claim,
//   - a hauler's trip is PARKED at issue (state held) and dropped only on
//     docking (BC2(i)), role filter, one draft per op, no silent no-op.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createOpEmergency, FLEET_ROLES } = require("../src/_secondary/playerCorporations/playerCorpOpEmergency");
const { createOpCargo } = require("../src/_secondary/playerCorporations/playerCorpOpCargo");
const opsModule = require("../src/_secondary/playerCorporations/playerCorpOps");

const CORP_ID = 77;
const OP_ID = "77-1";
const RALLY_STATION = 60001;
const OFFICE = { officeID: 9001, stationID: RALLY_STATION, flagID: 116 };
const WORK_OWNER = "corp:77";

function world(options = {}) {
  const items = new Map([[5001, { itemID: 5001, quantity: 1, locationID: 5000, ownerID: 2, flagID: 4 }]]);
  const holds = [];
  const diverts = [];
  const assigns = [];
  const claims = [];
  const clears = [];
  const wingBreaks = [];
  const resumed = [];
  const receipts = new Set();
  let deliveryBookings = 0;
  const movers = new Map((options.movers || [[1, "travelling"], [2, "travelling"], [3, "docked"], [6, "docked"]]));
  const flights = {
    get(characterID) { return movers.has(characterID) ? { flightID: `corp:${characterID}`, phase: movers.get(characterID), members: [{ characterID }] } : null; },
    divert(characterID, ownerID, destination, at) {
      diverts.push({ characterID, ownerID, destination, at });
      return { success: true };
    },
    assign(characterID, request, at) {
      assigns.push({ characterID, ownerID: request && request.ownerID, destination: request && request.destination, at });
      return { success: true };
    },
    claimOp(characterID, opID) {
      claims.push({ characterID, opID });
      return { success: true };
    },
    clearOp(characterID) {
      clears.push(characterID);
      return { success: true };
    },
  };
  const simulation = {
    ...(options.holdOf ? { holdOf() { return null; } } : {}),
    beginHold(characterID, ref, atMs, kind) {
      holds.push({ characterID, ref, atMs, kind });
      return { success: true, data: { cutAtMs: atMs } };
    },
  };
  const cargo = createOpCargo({
    officeFor() { return OFFICE; },
    dropCourier({ itemID, ownerID, locationID, flagID, key }) {
      if (receipts.has(key)) return { success: true, duplicate: true };
      const item = items.get(itemID);
      if (!item) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      item.ownerID = ownerID;
      item.locationID = locationID;
      item.flagID = flagID;
      receipts.add(key);
      return { success: true };
    },
    dropHaul() { return { success: true }; },
    writeDelivery() { return { success: true }; },
    resumeTrip(park) {
      resumed.push(park.tripKey);
      deliveryBookings += 1;
      return { success: true };
    },
    sourceOfficeOf() { return 8001; },
    parkedElsewhere() { return false; },
    checkpoint() { return { success: true }; },
  });
  const emergency = createOpEmergency({
    flights, simulation, cargo,
    ownerOf: () => WORK_OWNER,
    breakForOp(ids, info) { wingBreaks.push({ ids: [...ids], opID: info && info.opID }); return { success: true }; },
    resumeTargetOf: () => options.resumeTarget || null,
    rallyStationOf: () => RALLY_STATION,
    tripOf: (attendee) => (attendee && attendee.characterID === 2
      ? { tripKey: "courier:900", kind: "courier", contractID: 900, itemKeys: [{ itemID: 5001 }] }
      : null),
    checkpoint: () => ({ success: true }),
  });
  return { emergency, cargo, flights, simulation, holds, diverts, assigns, claims, clears, wingBreaks, resumed, items,
    get deliveryBookings() { return deliveryBookings; } };
}

function calledOp(overrides = {}) {
  return {
    opID: OP_ID,
    corporationID: CORP_ID,
    status: "rallying",
    staging: { solarSystemID: 30000142, beltID: 4001 },
    attendees: {
      1: { characterID: 1, fleetRole: "miner", careerRole: "miner", state: "travelling" },
      2: { characterID: 2, fleetRole: "hauler", careerRole: "industrialist", state: "travelling" },
      3: { characterID: 3, fleetRole: "dps", careerRole: "combat", state: "docked" },
      4: { characterID: 4, fleetRole: "miner", careerRole: "miner", state: "home" },
    },
    cargoParks: {},
    events: [],
    ...overrides,
  };
}

test("emergency draft cuts the hold NOW, claims and retargets each flight to the rally station", () => {
  const w = world();
  const result = w.emergency.issue(calledOp(), { roles: [], atMs: 1000 });
  assert.equal(result.success, true, result.errorMsg);
  const op = result.data.op;
  assert.deepEqual(op.emergencyDraft.roles, []);
  assert.deepEqual([...op.emergencyDraft.drafted].sort(), [1, 2, 3], "home member is not drafted");
  assert.equal(w.holds.length, 3);
  for (const hold of w.holds) {
    assert.equal(hold.kind, "op");
    assert.equal(hold.atMs, 1000);
    assert.equal(hold.ref, `op:${OP_ID}`);
  }
  // D2: one breakForOp for the drafted members, then the op claim on the flight.
  assert.deepEqual(w.wingBreaks, [{ ids: [1, 2, 3], opID: OP_ID }]);
  // BC3: op claim on the flight, one work owner per member.
  assert.equal(w.claims.length, 3);
  for (const claim of w.claims) assert.equal(claim.opID, OP_ID);
  // Flying members divert; the docked member is assigned (BC3).
  assert.equal(w.diverts.length, 2);
  assert.equal(w.assigns.length, 1);
  for (const call of [...w.diverts, ...w.assigns]) {
    assert.equal(call.ownerID, WORK_OWNER);
    assert.deepEqual(call.destination, { kind: "station", itemID: RALLY_STATION });
    assert.equal(call.at, 1000);
  }
  // BC2(i): the hauler's trip is recorded but NOTHING is dropped at issue.
  const park = op.cargoParks["2"];
  assert.ok(park, "the hauler has a parking row");
  assert.equal(park.state, "held");
  assert.equal(park.identity, `opcargo:${OP_ID}:2:courier:900`);
  assert.equal(w.items.get(5001).locationID, 5000, "nothing drops before docking");
});

test("with career admission wired (simulation.holdOf) the draft writes no hold of its own (admission owns the accepted cut)", () => {
  // Playtest-2 F: the draft's own hold replaced the op hold and starved the rally forever.
  const w = world({ holdOf: true });
  const result = w.emergency.issue(calledOp(), { roles: [], atMs: 1000 });
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual(w.holds, []);
  assert.equal(w.claims.length, 3, "the flights are still claimed and retargeted");
});

test("docking at the rally station runs the drop through the cargo module", () => {
  const w = world();
  const issued = w.emergency.issue(calledOp(), { roles: [], atMs: 1000 });
  const docked = w.emergency.docked(issued.data.op, 2, { stationID: RALLY_STATION }, 2000);
  assert.equal(docked.success, true, docked.errorMsg);
  assert.equal(docked.park.state, "parked");
  const item = w.items.get(5001);
  assert.equal(item.locationID, RALLY_STATION);
  assert.equal(item.ownerID, 2, "the member's hangar, not the corp office");
});

test("role filter drafts only that fleet role; one draft per op; bad input refuses", () => {
  const w = world();
  const issued = w.emergency.issue(calledOp(), { roles: ["hauler"], atMs: 1000 });
  assert.equal(issued.success, true, issued.errorMsg);
  assert.deepEqual(issued.data.op.emergencyDraft.roles, ["hauler"]);
  assert.deepEqual(issued.data.op.emergencyDraft.drafted, [2]);
  assert.equal(w.holds.length, 1);
  assert.equal(w.holds[0].characterID, 2);

  const second = w.emergency.issue(issued.data.op, { roles: [] });
  assert.equal(second.success, false);
  assert.equal(second.errorMsg, "PLAYER_CORP_OP_EMERGENCY_TAKEN");

  const badRole = w.emergency.issue(calledOp(), { roles: ["industrialist"] });
  assert.equal(badRole.success, false);
  assert.equal(badRole.errorMsg, "PLAYER_CORP_OP_EMERGENCY_ROLE_INVALID");

  const notCalled = w.emergency.issue(calledOp({ status: "draft" }), {});
  assert.equal(notCalled.success, false);
  assert.equal(notCalled.errorMsg, "PLAYER_CORP_OP_EMERGENCY_STATUS");

  const noRally = createOpEmergency({ flights: w.flights, simulation: w.simulation, rallyStationOf: () => 0 });
  const refused = noRally.issue(calledOp(), {});
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "PLAYER_CORP_OP_EMERGENCY_NO_RALLY");
});

test("a drafted member with no flight is reported, not silently dropped", () => {
  const w = world({ movers: [[1, "travelling"], [2, "travelling"]] });
  const issued = w.emergency.issue(calledOp(), { roles: [], atMs: 1000 });
  assert.equal(issued.success, true);
  assert.ok(issued.data.skipped.some((entry) => entry.characterID === 3 && entry.reason === "no-flight"));
  assert.ok(issued.data.op.emergencyDraft.drafted.includes(3));
});

test("a wing member is not diverted out of its wing without a break (never drags the wing)", () => {
  const w = world();
  const wingFlights = {
    get: (id) => (id === 2 ? { flightID: "corp_wing:2", phase: "travelling", members: [{ characterID: 2 }, { characterID: 5 }] } : null),
    claimOp: () => ({ success: true }),
    divert: () => { throw new Error("must not divert a whole wing"); },
    assign: () => ({ success: true }),
    clearOp: () => ({ success: true }),
  };
  const emergency = createOpEmergency({
    flights: wingFlights, simulation: w.simulation, cargo: w.cargo, ownerOf: () => WORK_OWNER,
    rallyStationOf: () => RALLY_STATION, tripOf: () => ({ tripKey: "courier:900", kind: "courier", contractID: 900, itemKeys: [{ itemID: 5001 }] }),
  });
  const issued = emergency.issue(calledOp({ attendees: {
    2: { characterID: 2, fleetRole: "hauler", careerRole: "industrialist", state: "travelling" },
  } }), { roles: ["hauler"] });
  assert.equal(issued.success, true, issued.errorMsg);
  assert.deepEqual(issued.data.skipped, [{ characterID: 2, reason: "wing-not-broken" }]);
  assert.equal(w.holds.length, 1, "the task is still cut now");
});

test("op end diverts to the saved intent target (never returnHome), clears the claim, resumes the cargo", () => {
  const target = { kind: "belt", itemID: 4001 };
  const w = world({ resumeTarget: target });
  const issued = w.emergency.issue(calledOp(), { roles: [], atMs: 1000 });
  const ended = w.emergency.end(issued.data.op, { atMs: 2000 });
  assert.equal(ended.success, true, ended.errorMsg);
  assert.equal(ended.data.done, false, "a parked trip keeps the op row open");
  assert.deepEqual(w.clears.sort(), [1, 2, 3], "the op claim is released at op end");
  // BC3: divert to the saved intent, not returnHome.
  const resumeDiverts = w.diverts.filter((entry) => entry.at === 2000);
  assert.equal(resumeDiverts.length, 3);
  for (const divert of resumeDiverts) assert.deepEqual(divert.destination, target);
  assert.equal(w.resumed.length, 1, "the parked trip resumed once");
  assert.equal(ended.data.op.emergencyDraft.resumeAtMs, 2000);
});

test("without an ownerOf dep the journey owner is corp_work:<characterID> (lane A v2)", () => {
  const w = world();
  const emergency = createOpEmergency({
    flights: w.flights, simulation: w.simulation, cargo: w.cargo,
    rallyStationOf: () => RALLY_STATION, tripOf: () => null,
  });
  const issued = emergency.issue(calledOp({ attendees: {
    1: { characterID: 1, fleetRole: "miner", careerRole: "miner", state: "travelling" },
  } }), { roles: ["miner"], atMs: 1000 });
  assert.equal(issued.success, true, issued.errorMsg);
  assert.equal(w.diverts[0].ownerID, "corp_work:1");
});

test("emergency FLEET_ROLES mirror playerCorpOps.FLEET_ROLES (no drift)", () => {
  assert.deepEqual([...FLEET_ROLES], [...opsModule.FLEET_ROLES]);
});
