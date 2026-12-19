"use strict";

require("./helpers/testEnv")();

// Rally batch 2a, G2 (audit 15 Dec, owner order 15 Dec item 6): a drafted hauler that carries a trip drops it at its USUAL
// station (its home office), not at the rally. Leg 1 flies to the usual station and docks; the drop happens there (one keyed
// move, delivery re-pointed at that office); only then leg 2 flies to the rally. Nothing is lost or moved twice.
// RED on an earlier dev build: the park station is the rally and the flight goes straight there.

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
const HOME_OFFICE = { officeID: 9100, stationID: HOME_STATION, flagID: 116 };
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
    describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: 0, lastWindow: { activity: "hauling" } }),
    beginHold(characterID, ref, atMs, kind) { calls.holds.push({ characterID, ref, atMs, kind }); return { success: true }; },
    beginOp() { return { success: true }; },
    endOp(characterID, opID, atMs) { calls.releases.push({ characterID, opID, atMs }); return { success: true }; },
  };
  const opCargo = {
    officeFor: (park, context) => (Number(context && context.stationID) === HOME_STATION ? HOME_OFFICE : OFFICE),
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
      if (item && [OFFICE.officeID, HOME_OFFICE.officeID].includes(Number(item.locationID))) item.locationID = DESTINATION_OFFICE;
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



test("G2 draft: a carried trip goes to the usual station first (not the rally) and is parked there", () => {
  const w = world();
  const opID = calledMiningOp(w);
  // The hauler is out on its run (flying), carrying the trip.
  const mover = w.flights.ensure({ characterID: HAULER });
  Object.assign(mover, { phase: "mission_holding", stationID: 0, missionJourney: { ownerID: `corp_work:${HAULER}`, kind: "corp_work", destination: { systemID: SYSTEM_ID, anchorID: 700001 }, status: "arrived" } });
  const drafted = w.ops.emergencyDraft({ ...w.base, opID, roles: ["hauler"] });
  assert.equal(drafted.success, true, drafted.errorMsg);
  assert.equal(w.calls.diverts.length, 1);
  assert.equal(w.calls.diverts[0].destination.anchorID, HOME_STATION, "leg 1: the usual station");
  assert.equal(w.calls.assigns.length, 0);
  const park = w.ops.getOp(CORP_ID, opID).cargoParks[String(HAULER)];
  assert.equal(park.stationID, HOME_STATION, "parked at the usual station, never the rally");
  assert.equal(w.calls.drops.length, 0, "nothing moves at issue");
});

test("G2 dock at the usual station: one drop into its office, then leg 2 to the rally; the rally dock moves nothing", () => {
  const w = world();
  const opID = calledMiningOp(w);
  const mover = w.flights.ensure({ characterID: HAULER });
  Object.assign(mover, { phase: "mission_holding", stationID: 0, missionJourney: { ownerID: `corp_work:${HAULER}`, kind: "corp_work", destination: { systemID: SYSTEM_ID, anchorID: 700001 }, status: "arrived" } });
  assert.equal(w.ops.emergencyDraft({ ...w.base, opID, roles: ["hauler"] }).success, true);
  // The flight docks at home (the journey is retired by dockAt).
  Object.assign(mover, { phase: "docked", stationID: HOME_STATION, missionJourney: null });
  const docked = w.ops.emergencyDocked({ corporationID: CORP_ID, opID, characterID: HAULER, stationID: HOME_STATION });
  assert.equal(docked.success, true, docked.errorMsg);
  const park = w.ops.getOp(CORP_ID, opID).cargoParks[String(HAULER)];
  assert.equal(park.state, "parked");
  assert.equal(w.calls.drops.length, 1);
  assert.equal(w.calls.drops[0].locationID, HOME_OFFICE.officeID, "the usual station's office");
  assert.equal(w.items.get(6001).locationID, HOME_OFFICE.officeID);
  assert.equal(w.calls.deliveries[0].fromOfficeID, HOME_OFFICE.officeID, "the delivery reads the usual office");
  assert.equal(w.calls.assigns.length, 1, "leg 2 is sent once the drop is done");
  assert.deepEqual(w.calls.assigns[0].destination, { systemID: SYSTEM_ID, anchorID: RALLY_STATION });
  // Docking at the rally later moves nothing second.
  assert.equal(w.ops.emergencyDocked({ corporationID: CORP_ID, opID, characterID: HAULER, stationID: RALLY_STATION }).success, true);
  assert.equal(w.calls.drops.length, 1, "cargo dropped exactly once");
  assert.equal(w.items.get(6001).locationID, HOME_OFFICE.officeID, "the goods stay where they were dropped");
});
