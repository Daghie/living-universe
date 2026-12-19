"use strict";

require("./helpers/testEnv")();

// Item 87 lane D1 (BC2/BC3): the emergency draft and the op cargo custody as the
// ops service exposes them - the Operations page command, the describe payload,
// the v4 guard the A-side jobs ask, the drop on docking, the loss while parked,
// and the op end that keeps the row until the parked trip is handed back.
// RED on an earlier dev build: ops has no emergencyDraft/emergencyDocked, no park row
// and no guard, so every row below fails (the modules do not exist there).

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildOps, member, CORP_ID, CEO_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");
// Lane A v4's shared guard: not on the dev base, so read lazily - on dev the
// first red row is the missing ops.emergencyDraft itself, not this import.
const guardModule = () => require("../src/_secondary/playerCorporations/jobs/cargoParkGuard");

const RALLY_STATION = 60009999;
const HOME_STATION = 60003760;
const SOURCE_OFFICE = 8001;
const DESTINATION_OFFICE = 10001;
const OFFICE = { officeID: 9001, stationID: RALLY_STATION, flagID: 116 };
const HAULER = 90000010;
const HAUL_DELIVERY = "700";

function world(options = {}) {
  const calls = { holds: [], releases: [], assigns: [], diverts: [], claims: [], clears: [], drops: [], deliveries: [], resumes: [] };
  const items = new Map([[6001, { itemID: 6001, quantity: 10, locationID: SOURCE_OFFICE, ownerID: CORP_ID, flagID: 116 }]]);
  const movers = new Map();
  function moverOf(characterID) {
    if (!movers.has(characterID)) {
      movers.set(characterID, {
        characterID, flightID: `corp:${characterID}`, phase: "docked",
        currentSystemID: SYSTEM_ID, stationID: HOME_STATION, missionJourney: null, intent: null, opID: null,
      });
    }
    return movers.get(characterID);
  }
  const flights = {
    get: (characterID) => movers.get(characterID) || null,
    ensure: (memberRow) => moverOf(memberRow.characterID),
    claimOp(characterID, opID) {
      calls.claims.push({ characterID, opID });
      const mover = moverOf(characterID);
      if (mover.opID && mover.opID !== opID) return { success: false, errorMsg: "PLAYER_CORP_FLIGHT_ON_ANOTHER_OP" };
      mover.opID = opID;
      return { success: true };
    },
    clearOp(characterID) {
      calls.clears.push(characterID);
      const mover = moverOf(characterID);
      mover.opID = null;
      return { success: true };
    },
    saveFlight(characterID, patch) { Object.assign(moverOf(characterID), patch); return { success: true }; },
    assign(characterID, request, at) {
      calls.assigns.push({ characterID, ownerID: request.ownerID, destination: { ...request.destination }, at });
      const mover = moverOf(characterID);
      mover.missionJourney = { ownerID: request.ownerID, kind: request.kind, destination: { ...request.destination }, status: "outbound" };
      return { success: true };
    },
    divert(characterID, ownerID, destination, at) {
      calls.diverts.push({ characterID, ownerID, destination: { ...destination }, at });
      const mover = moverOf(characterID);
      if (!mover.missionJourney || mover.missionJourney.ownerID !== ownerID) return { success: false, errorMsg: "JOURNEY_NOT_OWNED" };
      mover.missionJourney = { ...mover.missionJourney, destination: { ...destination }, status: "outbound" };
      return { success: true };
    },
    returnHome() { return { success: true }; },
    timing: () => ({ jumps: 2, etaMs: 2 * MINUTE }),
  };
  const sim = {
    describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: 0 }),
    beginHold(characterID, ref, atMs, kind) { calls.holds.push({ characterID, ref, atMs, kind }); return { success: true }; },
    beginOp() { return { success: true }; },
    endOp(characterID, opID, atMs) { calls.releases.push({ characterID, opID, atMs }); return { success: true }; },
  };
  const opCargo = {
    officeFor: () => OFFICE,
    dropHaul({ itemID, quantity, ownerID, locationID, key }) {
      calls.drops.push({ itemID, quantity, locationID, key });
      const item = items.get(itemID);
      if (!item) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      item.ownerID = ownerID;
      item.locationID = locationID;
      return { success: true, resultItemID: itemID };
    },
    writeDelivery(park, update) {
      calls.deliveries.push({ deliveryID: park.deliveryID, fromOfficeID: update.fromOfficeID, cargoPark: update.cargoPark });
      return { success: true };
    },
    resumeTrip(park) {
      calls.resumes.push(park.deliveryID);
      // The A-side unload reads the rally office the drop re-pointed the record at.
      const item = items.get(6001);
      if (item && Number(item.locationID) === Number(OFFICE.officeID)) item.locationID = DESTINATION_OFFICE;
      return { success: true };
    },
    sourceOfficeOf: () => SOURCE_OFFICE,
  };
  const harness = buildOps({
    roster: [member(HAULER, "Hauler One", "industrialist")],
    simulation: sim,
    corpFlights: flights,
    flightsEnabled: options.flightsEnabled || (() => true),
    stagingStationOf: () => RALLY_STATION,
    // The rally corp office (ops' own fallback reads deps.home; A2's wiring has none).
    home: options.home || ({ officeFor: () => OFFICE }),
    opHaulTripOf: options.opHaulTripOf
      || (() => ({ tripKey: `haul:${HAUL_DELIVERY}`, kind: "haul", deliveryID: HAUL_DELIVERY, itemKeys: [{ itemID: 6001, quantity: 10 }] })),
    opCargo: options.opCargo || opCargo,
  });
  return { ...harness, calls, flights, items, sim };
}

function calledMiningOp(w) {
  const created = w.ops.create({ ...w.base, type: "mining", stagingSystemID: SYSTEM_ID, waitAtHome: true });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = w.ops.callOp({ ...w.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  // No advanceOp here: lane C's rally sender must not fire before the draft, so
  // the emergency issue is the one that claims and sends the flight.
  return opID;
}

test("the ops emergencyDraft cuts the hold, claims the flight to the rally and parks the hauler's trip", () => {
  const w = world();
  const opID = calledMiningOp(w);
  const drafted = w.ops.emergencyDraft({ ...w.base, opID, roles: ["hauler"] });
  assert.equal(drafted.success, true, drafted.errorMsg);
  assert.deepEqual(drafted.data.drafted, [HAULER]);
  // BC3: the hold is cut NOW under the op's own hold ref.
  assert.deepEqual(w.calls.holds, [{ characterID: HAULER, ref: `op:${opID}`, atMs: w.clock.nowMs, kind: "op" }]);
  // The flight is claimed for the op and sent to the rally station (docked = assign).
  assert.deepEqual(w.calls.claims, [{ characterID: HAULER, opID }]);
  assert.equal(w.calls.assigns.length, 1);
  assert.deepEqual(w.calls.assigns[0].destination, { systemID: SYSTEM_ID, anchorID: RALLY_STATION });
  assert.equal(w.calls.assigns[0].ownerID, `corp_work:${HAULER}`);
  // BC2(i): the parking row is recorded at issue, nothing moves yet.
  const parked = w.ops.getOp(CORP_ID, opID);
  assert.equal(parked.cargoParks[String(HAULER)].state, "held");
  assert.equal(parked.cargoParks[String(HAULER)].corporationID, CORP_ID, "the park row names its corp for a restart");
  assert.equal(w.calls.drops.length, 0, "nothing moves at issue");
  // The Operations page payload says a draft is issued and what cargo it holds.
  const described = w.ops.describe(w.base).data.ops.find((op) => op.opID === opID);
  assert.equal(described.emergencyDraft.issued, true);
  assert.deepEqual(described.emergencyDraft.roles, ["hauler"]);
  assert.equal(described.emergencyDraft.cargo.total, 1);
  // The v4 guard answers the A-side jobs: the trip is paused while held.
  const guard = guardModule().cargoParkOf(HAULER, HAUL_DELIVERY);
  assert.ok(guard, "the guard must pause the hauled trip");
  assert.equal(guard.stationID, RALLY_STATION);
  assert.equal(guard.officeID, 0, "the rally office is known only at the drop, not while held");
  // One draft per op; only the CEO; flights off says so.
  assert.equal(w.ops.emergencyDraft({ ...w.base, opID, roles: [] }).errorMsg, "PLAYER_CORP_OP_EMERGENCY_TAKEN");
  assert.equal(w.ops.emergencyDraft({ ...w.base, requestedByCharacterID: 1, opID }).errorMsg, "PLAYER_CORP_CEO_REQUIRED");
  const off = world({ flightsEnabled: () => false });
  const offOp = calledMiningOp(off);
  assert.equal(off.ops.emergencyDraft({ ...off.base, opID: offOp }).errorMsg, "PLAYER_CORP_OP_EMERGENCY_OFF");
});

test("docking at the rally drops the cargo once, and a loss while parked books the hull only", () => {
  const w = world();
  const opID = calledMiningOp(w);
  assert.equal(w.ops.emergencyDraft({ ...w.base, opID }).success, true);
  const docked = w.ops.emergencyDocked({ corporationID: CORP_ID, opID, characterID: HAULER, stationID: RALLY_STATION });
  assert.equal(docked.success, true, docked.errorMsg);
  const park = w.ops.getOp(CORP_ID, opID).cargoParks[String(HAULER)];
  assert.equal(park.state, "parked");
  assert.equal(w.calls.drops.length, 1);
  assert.equal(w.calls.drops[0].locationID, OFFICE.officeID, "the rally corp office");
  assert.equal(w.calls.drops[0].key, `opcargo:${opID}:${CORP_ID}:${HAUL_DELIVERY}:6001:drop`);
  assert.equal(w.items.get(6001).locationID, OFFICE.officeID);
  // BC2(ii): the delivery reads the rally office, with the park in the same save.
  assert.equal(w.calls.deliveries[0].fromOfficeID, OFFICE.officeID);
  assert.equal(w.calls.deliveries[0].cargoPark.opID, opID);
  // The guard now names the rally office the trip is parked in.
  assert.equal(guardModule().cargoParkOf(HAULER, HAUL_DELIVERY).officeID, OFFICE.officeID);
  // A docking replay moves nothing second.
  assert.equal(w.ops.emergencyDocked({ corporationID: CORP_ID, opID, characterID: HAULER, stationID: RALLY_STATION }).success, true);
  assert.equal(w.calls.drops.length, 1);
  // BC2(iv): the hauler's hull is lost; the parked goods stay and the guard keeps pausing.
  const lost = w.ops.markLost(CORP_ID, opID, HAULER);
  assert.equal(lost.success, true, lost.errorMsg);
  const after = w.ops.getOp(CORP_ID, opID);
  assert.equal(after.attendees[String(HAULER)].state, "lost");
  assert.equal(after.cargoParks[String(HAULER)].state, "parked");
  assert.equal(typeof after.cargoParks[String(HAULER)].lostAtMs, "number");
  assert.equal(w.items.get(6001).locationID, OFFICE.officeID, "the goods are kept at the rally");
  assert.ok(guardModule().cargoParkOf(HAULER, HAUL_DELIVERY), "still paused: the trip is not settled lost");
});

test("op end keeps the row while the park is not delivered; the A-side resume closes it and the op closes", () => {
  const w = world();
  const opID = calledMiningOp(w);
  assert.equal(w.ops.emergencyDraft({ ...w.base, opID }).success, true);
  assert.equal(w.ops.emergencyDocked({ corporationID: CORP_ID, opID, characterID: HAULER, stationID: RALLY_STATION }).success, true);
  // A called op is cancelled: everyone heads home; the row stays until closed.
  assert.equal(w.ops.closeOp({ ...w.base, opID }).success, true);
  let closedReport = null;
  for (let step = 0; step < 6 && !closedReport; step += 1) {
    w.clock.nowMs += 2 * MINUTE;
    const advanced = w.ops.advanceOp(CORP_ID, opID, w.clock.nowMs);
    if (advanced && advanced.data && advanced.data.report) closedReport = advanced.data.report;
  }
  // The parked trip resumed (the A-side resume validates on every retry; the
  // goods move once, guarded by the record's own stage)...
  assert.ok(w.calls.resumes.length >= 1, "the parked trip resumed");
  assert.ok(w.calls.resumes.every((entry) => entry === HAUL_DELIVERY));
  assert.equal(w.items.get(6001).locationID, DESTINATION_OFFICE);
  // ...but the op row is KEPT while the park is not delivered: the haul code
  // has not reported the resume yet, so closedReport is still null.
  assert.equal(closedReport, null);
  assert.ok(w.ops.getOp(CORP_ID, opID), "the op row is kept while the park is pending");
  // The A-side says the trip resumed from the rally (v4 guard onResume): the
  // park is handed back; the next pass closes the op.
  guardModule().resumePark(HAULER, HAUL_DELIVERY, { stationID: RALLY_STATION });
  for (let step = 0; step < 4 && !closedReport; step += 1) {
    w.clock.nowMs += 2 * MINUTE;
    const advanced = w.ops.advanceOp(CORP_ID, opID, w.clock.nowMs);
    if (advanced && advanced.data && advanced.data.report) closedReport = advanced.data.report;
  }
  assert.ok(closedReport, "the op closes once the parked trip is handed back");
  assert.equal(w.ops.getOp(CORP_ID, opID), null);
  assert.ok(w.calls.resumes.every((entry) => entry === HAUL_DELIVERY), "one trip, never another");
});

test("with A2's real opCargo wiring the shapes match: tripKey/officeID, dropHaul, writeDelivery merge and cargoPark", () => {
  // Coord asked for the inferred A2 shapes checked against the real module:
  // tripKey courier:/haul:, park officeID = delivery.fromOfficeID, writeDelivery
  // merging carried ids by index, resumeTrip record-only.
  const repoRows = {};
  const repo = {
    read: (_table, path) => ({ success: true, data: repoRows[path] !== undefined ? JSON.parse(JSON.stringify(repoRows[path])) : {} }),
    write: (_table, path, value) => { repoRows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: () => ({ success: true }),
  };
  const deliveryRecord = {
    deliveryID: HAUL_DELIVERY, memberID: HAULER, stage: "inbound",
    fromOfficeID: SOURCE_OFFICE, carried: [{ itemID: 6001, quantity: 10 }],
  };
  // The folder row is what opHaulTripOf scans; the leaf is what writeDelivery saves.
  repoRows[`/deliveries/${CORP_ID}`] = { [HAUL_DELIVERY]: deliveryRecord };
  repoRows[`/deliveries/${CORP_ID}/${HAUL_DELIVERY}`] = deliveryRecord;
  const moves = [];
  const home = {
    officeFor: () => OFFICE,
    dropToHangar(request) { moves.push(request); return { success: true, data: { itemIDs: [9002] } }; },
  };
  const wiringDeps = {
    engine: { itemStore: { transferItemToOwnerLocationIdempotent: () => ({ success: true }) } },
    home,
    table: "t",
    repo: () => repo,
    readContracts: () => ({ getContractRecord: () => ({ plasticWrapItemID: 4242 }) }),
    log: null,
  };
  const wiring = require("../src/_secondary/playerCorporations/playerCorpOpCargoWiring").createCorpOpCargoWiring(wiringDeps);
  const w = world({ opCargo: wiring.opCargo, opHaulTripOf: wiring.opHaulTripOf, home });
  const opID = calledMiningOp(w);
  assert.equal(w.ops.emergencyDraft({ ...w.base, opID, roles: ["hauler"] }).success, true);
  const park = w.ops.getOp(CORP_ID, opID).cargoParks[String(HAULER)];
  assert.equal(park.tripKey, `haul:${HAUL_DELIVERY}`, "A2's trip key is the opcargo identity tail");
  assert.equal(park.officeID, SOURCE_OFFICE, "the park carries the delivery's fromOfficeID as its officeID");
  assert.equal(park.corporationID, CORP_ID, "the park row names its corp (restart resume fallback)");
  // Docking runs A2's dropHaul: source office -> the rally office, keyed.
  const docked = w.ops.emergencyDocked({ corporationID: CORP_ID, opID, characterID: HAULER, stationID: RALLY_STATION });
  assert.equal(docked.success, true, docked.errorMsg);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].fromOfficeID, SOURCE_OFFICE);
  assert.equal(moves[0].officeID, OFFICE.officeID);
  assert.equal(moves[0].items[0].itemID, 6001);
  assert.equal(moves[0].key, `playerCorp:opcargo:${opID}:${CORP_ID}:${HAUL_DELIVERY}:6001:drop`);
  // writeDelivery re-points the SAME record: fromOfficeID, the merged result id
  // and the cargo park in one save (A2's index merge of the carried lines).
  const record = repoRows[`/deliveries/${CORP_ID}/${HAUL_DELIVERY}`];
  assert.equal(record.fromOfficeID, OFFICE.officeID);
  assert.equal(record.carried[0].itemID, 9002, "the merge result id replaces the carried line");
  assert.equal(record.cargoPark.opID, opID);
  assert.equal(record.cargoPark.stationID, RALLY_STATION);
  // The guard reads the same row (the jobs then pause the trip).
  assert.equal(guardModule().cargoParkOf(HAULER, HAUL_DELIVERY).opID, opID, "a string op id survives the guard");
  // Restart between drop and pickup: a FRESH wiring has no in-memory
  // delivery->corp map, so the resume and the record save read the park's own
  // corporationID; the op end then completes instead of waiting for ever.
  const freshWiring = require("../src/_secondary/playerCorporations/playerCorpOpCargoWiring").createCorpOpCargoWiring(wiringDeps);
  const restartPark = w.ops.getOp(CORP_ID, opID).cargoParks[String(HAULER)];
  assert.equal(freshWiring.opCargo.resumeTrip(restartPark).success, true, "a restart resumes from park.corporationID");
  assert.equal(freshWiring.opCargo.writeDelivery(restartPark, {
    fromOfficeID: OFFICE.officeID, items: [{ itemID: 9002, quantity: 10 }],
  }).success, true);
});

test("lane C's rally sender works over A2's composition flightsView (claim + assign + flight ETA)", () => {
  // The integration base wires corpFlights to the A2 composition view; the view
  // must forward claimOp/saveFlight/timing, or lane C's issueFlightRally would
  // never claim, save the pre-op target or get an ETA (my earlier concern).
  const w = world();
  const { createCorpFlightComposition } = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");
  const engine = { ...w.flights, registerRole: () => ({}) };
  const composition = createCorpFlightComposition({
    flights: engine,
    routes: { getRoute: () => null },
    store: { getMember: (id) => ({ characterID: id, memberID: id, corporationID: CORP_ID }) },
    now: () => w.clock.nowMs,
    log: null,
  });
  const w2 = buildOps({
    roster: [member(HAULER, "Hauler One", "industrialist")],
    repo: w.repo,
    startMs: w.clock.nowMs,
    corpFlights: composition.flightsView(),
    flightsEnabled: () => true,
    stagingStationOf: () => RALLY_STATION,
    home: { officeFor: () => OFFICE },
  });
  const opID = calledMiningOp(w2);
  w2.clock.nowMs += 2 * MINUTE;
  w2.ops.advanceOp(CORP_ID, opID, w2.clock.nowMs);
  const claims = w.calls.claims.filter((entry) => String(entry.opID) === String(opID));
  assert.deepEqual(claims, [{ characterID: HAULER, opID }], "the view forwards claimOp");
  const assignment = w.calls.assigns.find((entry) => entry.characterID === HAULER);
  assert.ok(assignment, "the docked member is assigned to the rally through the view");
  assert.deepEqual(assignment.destination, { systemID: SYSTEM_ID, anchorID: RALLY_STATION });
  const attendee = w2.ops.getOp(CORP_ID, opID).attendees[String(HAULER)];
  assert.equal(attendee.etaAtMs, w2.clock.nowMs + 2 * MINUTE, "the ETA is the flight's own timing through the view");
});
