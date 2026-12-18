"use strict";

require("./helpers/testEnv")();

// Item 87 fixC (RV-87 finding 7; design CORP-PRESENCE-DESIGN-20261207.md r3
// section 8a, owner ruled A3 IN): the WING FORMATION trigger in the running
// product. Lane D2's playerCorpWings.js existed as API + tests only; these rows
// drive the REAL composition (createCorpFlightComposition) over the REAL frozen
// engine (createCorpFlights), i.e. the same objects wiring.js builds and the
// simulation calls at every window start/end. Only the store rows and the
// travel factory are fakes.
//
// Rows (each must go RED when its behaviour is reverted; bites listed in the
// handoff):
//   R1 the real composition tick forms ONE wing of 2..4 same-role same-center
//      pilots: one flight (corp_wing:<lead>), one journey, members[]/pointers;
//      a 5th same-center pilot flies solo (max 4 per wing)
//   R2 a different role or a different center forms no wing
//   R3 an op draft (the production wings bridge ops uses) breaks the wing;
//      the drafted member is freed to fly its own flight
//   R4 a member hull lost mid-window books that member once (73c via the
//      production loss hook) and the wing continues with the rest
//   R5 a restart with a wing in flight rebuilds the SAME wing from the saved
//      rows: one mover, no duplicate flight, no second journey
//   R6 switch OFF: nothing forms (each member flies solo) while window-end
//      cleanup still clears a wing formed earlier

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");
const { createCorpRouteBook } = require("../src/_secondary/playerCorporations/playerCorpFlightRoutes");
const {
  createCorpFlightComposition, createCorpWingsBridge, createCorpWingLossHook,
} = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");

const T0 = 1_800_000_000_000;
const MINUTE = 60 * 1000;
const WINDOW_MS = 20 * MINUTE;
const HOME_SYSTEM = 30_000_142;
const CENTER_A = 60_003_760;
const CENTER_B = 60_003_761;
const BELT = 40_009_001;
const CORP = 98_000_001;

function broadcast(value) { return value == null ? null : JSON.parse(JSON.stringify(value)); }

// The route book over a one-hop map (home -> duty), like the A2 rows.
function routeBook(now) {
  return createCorpRouteBook({
    getShortestPath: (from, to) => [Number(from), Number(to)],
    gateBetween: (from, to) => ({ sourceGateID: 50_000_000 + Number(from), destinationGateID: 50_000_000 + Number(to) }),
    now,
  });
}

// The production pieces wiring.js assembles, with only the store rows and the
// journey engine replaced: the REAL corp flight foundation + the REAL
// composition (which builds the wings module and drives it at window starts).
function build({ members, rows, travel, isEnabled = () => true, log = null, nowMs = T0, basePlacement = null, ownerPorts = {} }) {
  const membersById = new Map(members.map((member) => [Number(member.characterID), member]));
  // Item 87 fixC2 (RV-87 61): how many rows the composition reads in a wave.
  const reads = { listMembers: 0, getSimulation: 0 };
  const store = {
    getMember: (id) => membersById.get(Number(id)) || null,
    getSimulation: (id) => { reads.getSimulation += 1; return rows.get(Number(id)) || null; },
    saveSimulation: (row) => { rows.set(Number(row.characterID), broadcast(row)); return { success: true }; },
    listMembers: ({ corporationID } = {}) => {
      reads.listMembers += 1;
      return [...membersById.values()]
        .filter((member) => !corporationID || Number(member.corporationID) === Number(corporationID))
        .map(broadcast);
    },
  };
  let flights = null;
  const journeys = {
    assign(flightID, spec, at) {
      travel.assign.push({ flightID, spec: broadcast(spec), at });
      const mover = flights.list().find((entry) => entry.flightID === String(flightID)) || null;
      if (!mover) return { success: false, errorMsg: "JOURNEY_FLIGHT_UNKNOWN" };
      mover.missionJourney = {
        ownerID: spec.ownerID, kind: spec.kind, destination: broadcast(spec.destination),
        status: "outbound", systemIDs: [mover.currentSystemID, spec.destination.systemID], cursor: 0,
      };
      mover.nextTransitionAtMs = at + 1_000;
      // The real journey's first tick leaves the berth; a window that ends right
      // after its start flies home from space (fixR9w rows read it).
      mover.phase = "mission_transit";
      return { success: true };
    },
    divert(flightID, ownerID, destination, at) {
      travel.divert.push({ flightID, ownerID, destination: broadcast(destination), at });
      return { success: true };
    },
    returnHome(flightID, ownerID, at) {
      travel.returnHome.push({ flightID, ownerID, at });
      const mover = flights.list().find((entry) => entry.flightID === String(flightID)) || null;
      if (mover) { mover.phase = "mission_returning"; mover.nextTransitionAtMs = at + 1_000; }
      return { success: true };
    },
    timing: () => ({ etaMs: 10 * MINUTE, jumps: 1, stepMs: 60_000 }),
    pathTo: (source, target) => [Number(source), Number(target)],
    tick() { return false; },
  };
  flights = createCorpFlights({
    ownerPorts,
    createTravel: () => ({ journeys }),
    getMember: (id) => membersById.get(Number(id)) || null,
    readRow: (id) => rows.get(Number(id)) || null,
    saveRow: (row) => { rows.set(Number(row.characterID), broadcast(row)); return { success: true }; },
    identity: {
      actorOf: (mover) => corpActorShape(membersById.get(Number(mover && mover.characterID)) || {}),
      fittedShipOf: () => null,
    },
    now: () => nowMs,
    log,
  });
  const composition = createCorpFlightComposition({
    flights, store, routes: routeBook(() => nowMs), now: () => nowMs, log,
    // wiring.js: the switch is playerCorpFlightsEnabled, read at call time.
    wingsEnabled: isEnabled,
    // wiring.js: the corp CENTER of a member (operation centers / basePlacement),
    // not its home station (RV-87 60(b)).
    ...(basePlacement ? { basePlacement } : {}),
  });
  return { store, flights, composition, membersById, reads };
}

function member(characterID, careerRole, centerID) {
  return {
    characterID, corporationID: CORP, allianceID: 0, state: "active", careerRole,
    homeSystemID: HOME_SYSTEM, homeStationID: centerID,
    activeHullID: `h-${characterID}`, hangar: [{ hullID: `h-${characterID}`, typeID: 602 }],
  };
}

// A member row with its window OPEN at `at` (the shape the simulation saves at
// the window start before it calls the flight layer: withIntent -> windowIntent).
function openWindow(rows, characterID, serial, startMs = T0, endMs = T0 + WINDOW_MS, planned = null) {
  const row = {
    characterID, serial, settledThroughMs: startMs,
    flight: {
      windowIntent: {
        serial, key: `pcs:${characterID}:${serial}`, takenAtMs: startMs,
        windowStartMs: startMs, windowEndMs: endMs,
        // The frozen plan the window start saved (the flight reads its
        // belt/anchor from it; a window without a work plan flies nothing).
        planned: planned || { activity: "mining", systemID: HOME_SYSTEM, siteID: BELT, beltID: BELT },
      },
    },
  };
  rows.set(Number(characterID), row);
  return row;
}

// The production role-window call the simulation makes for a combat/explorer/
// logistics member (playerCorpSimulation.js: roles.startForMember(member, ...)).
function startRole(composition, membersById, rows, characterID, systemID, at = T0) {
  const memberRow = rows.get(Number(characterID));
  return composition.roles().startForMember(membersById.get(Number(characterID)), {
    member: membersById.get(Number(characterID)), row: memberRow,
    windowStartMs: T0, windowEndMs: T0 + WINDOW_MS, systemID, activity: "ratting", at,
  });
}

// The one production window-start call the simulation makes for a miner
// (playerCorpSimulation.js: minerFlight.beginWindow({member,row,intent,at})).
function startMiner(composition, membersById, rows, characterID, at = T0) {
  const memberRow = rows.get(Number(characterID));
  return composition.miner().beginWindow({
    member: membersById.get(Number(characterID)),
    row: memberRow,
    intent: memberRow.flight.windowIntent,
    at,
  });
}

function wingOf(composition, characterID) {
  return composition.wings().get(characterID);
}

test("R1 the real composition tick forms one wing of 2..4 same-role same-center pilots (one flight, one journey)", () => {
  const members = [
    member(201, "miner", CENTER_A), member(202, "miner", CENTER_A),
    member(203, "miner", CENTER_A), member(204, "miner", CENTER_A),
    member(205, "miner", CENTER_A),
  ];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const logs = [];
  const h = build({ members, rows, travel, log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) } });
  for (const id of [201, 202, 203, 204, 205]) openWindow(rows, id, 1);

  // Each member's window starts through the production call, in order.
  assert.equal(startMiner(h.composition, h.membersById, rows, 201).success, true);
  assert.equal(startMiner(h.composition, h.membersById, rows, 202).success, true);
  assert.equal(startMiner(h.composition, h.membersById, rows, 203).success, true);
  assert.equal(startMiner(h.composition, h.membersById, rows, 204).success, true);
  const fifth = startMiner(h.composition, h.membersById, rows, 205);
  assert.equal(fifth.success, true);

  // ONE multi-actor flight for 201..204 (the foundation's wing shape).
  const wingMover = h.flights.get(201);
  assert.ok(wingMover, "the lead has a mover");
  assert.equal(wingMover.flightID, "corp_wing:201");
  assert.equal(Number(wingMover.leadCharacterID), 201);
  assert.deepEqual(wingMover.actorIDs, [201, 202, 203, 204]);
  for (const id of [202, 203, 204]) assert.equal(h.flights.get(id), wingMover, `${id} is on the wing`);
  assert.equal(h.flights.list().length, 2, "the wing + the solo 5th pilot, nothing else");

  // BC4: the lead row owns the flight; each member row points at the lead.
  const leadFlight = rows.get(201).flight;
  assert.equal(leadFlight.flightID, "corp_wing:201");
  assert.deepEqual(leadFlight.members.map((entry) => entry.characterID), [201, 202, 203, 204]);
  for (const entry of leadFlight.members) assert.match(entry.tripKey, /^pcs:\d+:1$/);
  for (const id of [202, 203, 204]) {
    assert.equal(rows.get(id).flight.wingLeadID, 201, `${id} carries wingLeadID`);
    assert.equal(rows.get(id).flight.flightID, "corp_wing:201");
  }
  assert.equal(h.composition.wings().get(204).members.length, 4);
  assert.equal(h.composition.wings().get(204).role, "miner");
  assert.equal(h.composition.wings().get(204).centerID, CENTER_A);

  // ONE journey for the wing: only the lead's window start assigned; a riding
  // member starts no flight of its own (and the 5th pilot, solo, does).
  assert.deepEqual(travel.assign.map((entry) => entry.flightID), ["corp:201", "corp:205"]);
  assert.equal(travel.assign[0].spec.destination.systemID, HOME_SYSTEM);
  // The 5th same-center miner is not in the wing and flies its own flight.
  assert.equal(h.flights.get(205).flightID, "corp:205");
  assert.equal(h.flights.get(205).members.length, 1);
});

test("R2 a different role or a different center forms no wing", () => {
  const members = [
    member(201, "miner", CENTER_A), member(202, "miner", CENTER_A),
    member(301, "combat", CENTER_A), member(204, "miner", CENTER_B), member(205, "miner", CENTER_B),
  ];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  for (const id of [201, 202, 301, 204, 205]) openWindow(rows, id, 1);

  assert.equal(startMiner(h.composition, h.membersById, rows, 201).success, true);
  assert.equal(startMiner(h.composition, h.membersById, rows, 202).success, true);
  // combat: through the production role-window call, next to the miners.
  const roles = h.composition.roles();
  const combat = roles.startForMember(h.membersById.get(301), {
    member: h.membersById.get(301), row: rows.get(301),
    windowStartMs: T0, windowEndMs: T0 + WINDOW_MS, systemID: HOME_SYSTEM, activity: "ratting", at: T0,
  });
  assert.equal(combat.success, true);
  // the other center, both miners starting there.
  assert.equal(startMiner(h.composition, h.membersById, rows, 204).success, true);
  assert.equal(startMiner(h.composition, h.membersById, rows, 205).success, true);

  assert.equal(h.flights.get(201).flightID, "corp_wing:201", "the same-center miners did wing");
  assert.deepEqual(h.flights.get(201).actorIDs, [201, 202]);
  assert.equal(h.flights.get(301).flightID, "corp:301", "a different role never joins");
  assert.equal(h.flights.get(204).flightID, "corp_wing:204", "the other center wings with its own center only");
  assert.deepEqual(h.flights.get(204).actorIDs, [204, 205]);
  assert.equal(wingOf(h.composition, 301), null);
  assert.equal(wingOf(h.composition, 201).members.length, 2);
  assert.equal(wingOf(h.composition, 204).centerID, CENTER_B);
});

test("R3 an op draft breaks the wing; the drafted member is freed to fly its own flight", () => {
  const members = [
    member(201, "miner", CENTER_A), member(202, "miner", CENTER_A),
    member(203, "miner", CENTER_A), member(204, "miner", CENTER_A),
  ];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  for (const id of [201, 202, 203, 204]) openWindow(rows, id, 1);
  for (const id of [201, 202, 203, 204]) startMiner(h.composition, h.membersById, rows, id);
  assert.equal(h.flights.get(201).actorIDs.length, 4);

  // The exact object wiring.js hands to createOps (deps.wings); ops calls it
  // when the draft is accepted, before the rally issue.
  const bridge = createCorpWingsBridge(() => h.composition);
  const broken = bridge.breakForOp([202], { opID: 77, atMs: T0 + MINUTE });
  assert.equal(broken.success, true);
  assert.equal(broken.broken.length, 1);
  assert.equal(broken.broken[0].wingID, "corp_wing:201");

  // The drafted member is off the wing (no wing pointer) and, fixR9w, flies ON
  // on its own flight with its own copy of the journey: ops' divert (a flying
  // mover diverts, a docked one assigns) then sends that flight to the rally.
  const drafted = h.flights.get(202);
  assert.ok(drafted, "the drafted member keeps a mover of its own");
  assert.notEqual(drafted, h.flights.get(201), "the drafted member no longer rides the wing");
  assert.equal(rows.get(202).flight.wingLeadID, undefined);
  assert.equal(rows.get(202).flight.flightID, "corp:202");
  assert.ok(drafted.missionJourney, "the drafted member keeps its journey (fixR9w)");
  const freed = h.flights.ensure(h.membersById.get(202), T0 + MINUTE);
  assert.equal(freed, drafted, "ops.issueFlightRally's ensure answers the same flight");
  assert.equal(freed.flightID, "corp:202");
  assert.deepEqual(freed.actorIDs, [202]);

  // The wing continues with the rest, one flight.
  const wing = wingOf(h.composition, 201);
  assert.deepEqual(wing.members.map((entry) => entry.characterID), [201, 203, 204]);
  assert.equal(h.flights.get(203), h.flights.get(201));
  assert.equal(h.flights.list().filter((mover) => String(mover.flightID).startsWith("corp_wing:")).length, 1);
});

test("R4 a member hull lost mid-window is booked once for that member (73c) and the wing continues", () => {
  const members = [
    member(201, "miner", CENTER_A), member(202, "miner", CENTER_A),
    member(203, "miner", CENTER_A),
  ];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  for (const id of [201, 202, 203]) openWindow(rows, id, 4);
  for (const id of [201, 202, 203]) startMiner(h.composition, h.membersById, rows, id);
  assert.equal(h.flights.get(201).actorIDs.length, 3);

  // The exact hook wiring.js builds the corp flight runtime with (fixB books
  // the 73c marker on the member's simulation row; fixC takes it out of the wing).
  const marked = [];
  const hook = createCorpWingLossHook({
    getComposition: () => h.composition,
    markHullLost: (characterID, info) => { marked.push({ characterID, info }); return { success: true }; },
    hullOf: (characterID) => ({ typeID: Number(characterID) === 203 ? 621 : 602 }),
  });
  hook(h.flights.get(201), 203, T0 + 5 * MINUTE);

  // Booked once for THAT member, with its window's own tripKey (fixB rule).
  assert.equal(marked.length, 1);
  assert.equal(marked[0].characterID, 203);
  assert.equal(marked[0].info.atMs, T0 + 5 * MINUTE);
  assert.equal(marked[0].info.shipTypeID, 621);
  const wing = wingOf(h.composition, 201);
  assert.deepEqual(wing.members.map((entry) => entry.characterID), [201, 202], "the wing continues with the rest");
  assert.equal(wing.losses.length, 1);
  assert.equal(wing.losses[0].characterID, 203);
  assert.equal(wing.losses[0].tripKey, "pcs:203:4", "the loss keeps the window's key");
  assert.equal(h.flights.get(203), null);
  // A replay of the same loss never books a second wing loss row.
  const replay = h.composition.wings().onMemberLost(203, { atMs: T0 + 6 * MINUTE });
  assert.equal(replay.replayed, true);
  assert.equal(wingOf(h.composition, 201).losses.length, 1);
});

test("R5 a restart with a wing in flight rebuilds the SAME wing from the saved rows (no duplicate flight, no second journey)", () => {
  const members = [
    member(201, "miner", CENTER_A), member(202, "miner", CENTER_A),
    member(203, "miner", CENTER_A),
  ];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  for (const id of [201, 202, 203]) openWindow(rows, id, 1);
  for (const id of [201, 202, 203]) startMiner(h.composition, h.membersById, rows, id);
  const original = wingOf(h.composition, 201);
  assert.deepEqual(original.members.map((entry) => entry.characterID), [201, 202, 203]);
  assert.equal(travel.assign.length, 1, "one journey before the restart");

  // Restart: fresh foundation + fresh composition over the SAME saved rows.
  const travel2 = { assign: [], divert: [], returnHome: [] };
  const restarted = build({ members, rows, travel: travel2 });
  assert.equal(restarted.flights.list().length, 0, "nothing in memory before the first wake");
  // The next window start of a member (202) rebuilds the wing from its row
  // pointer; the riding member starts no flight of its own.
  const begun = startMiner(restarted.composition, restarted.membersById, rows, 202, T0 + MINUTE);
  assert.equal(begun.success, true);
  const rebuilt = restarted.flights.get(202);
  assert.ok(rebuilt, "the member row pointer found the wing after the restart");
  assert.equal(rebuilt.flightID, "corp_wing:201", "the same wing");
  assert.equal(rebuilt.members.length, 3);
  assert.deepEqual(rebuilt.actorIDs, [201, 202, 203]);
  assert.equal(restarted.flights.list().length, 1, "ONE mover after the restart");
  assert.equal(travel2.assign.length, 0, "no journey is re-assigned: the saved wing/its journey resume");
  const same = restarted.composition.wings().get(203);
  assert.equal(same.wingID, "corp_wing:201");
  assert.deepEqual(same.members.map((entry) => entry.characterID), [201, 202, 203]);
  assert.equal(rows.get(201).flight.flightID, "corp_wing:201");
  assert.equal(rows.get(203).flight.wingLeadID, 201);
});

test("R6 switch OFF: nothing forms (each member flies solo); window-end cleanup still clears a wing", () => {
  let on = false;
  const members = [
    member(201, "miner", CENTER_A), member(202, "miner", CENTER_A), member(203, "miner", CENTER_A),
  ];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel, isEnabled: () => on });
  for (const id of [201, 202, 203]) openWindow(rows, id, 1);
  for (const id of [201, 202, 203]) startMiner(h.composition, h.membersById, rows, id);
  assert.equal(h.composition.wings().get(201), null, "switch OFF: no wing exists");
  assert.deepEqual(h.flights.list().map((mover) => mover.flightID), ["corp:201", "corp:202", "corp:203"]);
  assert.equal(travel.assign.length, 3, "each member flies its own solo window");

  // Switch ON, fresh rows: a wing forms; flipping OFF again still lets a
  // window end clear it (the module's cleanup rule: never strand a member).
  on = true;
  const rows2 = new Map();
  const travel2 = { assign: [], divert: [], returnHome: [] };
  const h2 = build({ members, rows: rows2, travel: travel2, isEnabled: () => on });
  for (const id of [201, 202, 203]) openWindow(rows2, id, 2);
  for (const id of [201, 202, 203]) startMiner(h2.composition, h2.membersById, rows2, id);
  assert.equal(h2.flights.get(201).flightID, "corp_wing:201");
  on = false;
  // A member's window ends through the composition's own endWindow hook.
  h2.composition.miner().endWindow(202, T0 + 30 * MINUTE);
  assert.equal(h2.flights.get(202).flightID, "corp:202", "the member left the wing (solo again)");
  assert.equal(rows2.get(202).flight.wingLeadID, undefined);
  assert.deepEqual(wingOf(h2.composition, 201).members.map((entry) => entry.characterID), [201, 203],
    "the rest keep the wing");
  // And nothing new forms while off.
  const fourth = member(204, "miner", CENTER_A);
  h2.membersById.set(204, fourth);
  openWindow(rows2, 204, 2);
  assert.equal(startMiner(h2.composition, h2.membersById, rows2, 204).success, true);
  assert.equal(h2.flights.get(204).flightID, "corp:204", "a new window does not wing while off");
});

// ---- item 87 fixC2 (RV-87 re-check fixC 59/60/61): the wing's ONE duty site ----
// Design CORP-PRESENCE-DESIGN-20261207.md section 8a (owner ruled A3 IN): a wing
// has ONE shared duty site and its members work THAT site. The rows below drive
// the same production calls the simulation makes at a window start.

test("R7 a role wing (2 combat pilots, different planned systems) flies ONE journey and the rider's booking names the LEAD's site", () => {
  const S1 = HOME_SYSTEM;
  const S2 = 30_000_144;
  const members = [member(201, "combat", CENTER_A), member(202, "combat", CENTER_A)];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  openWindow(rows, 201, 1, T0, T0 + WINDOW_MS, { activity: "ratting", systemID: S1 });
  openWindow(rows, 202, 1, T0, T0 + WINDOW_MS, { activity: "ratting", systemID: S2 });

  const lead = startRole(h.composition, h.membersById, rows, 201, S1);
  assert.equal(lead.success, true);
  const rider = startRole(h.composition, h.membersById, rows, 202, S2);
  assert.equal(rider.success, true);
  assert.equal(rider.riding, true, "the second pilot rides the wing");
  assert.equal(rider.flightID, "corp_wing:201");

  // ONE journey for the wing, to the LEAD's planned system.
  assert.deepEqual(travel.assign.map((entry) => entry.flightID), ["corp:201"], "only the lead assigns");
  assert.equal(travel.assign[0].spec.destination.systemID, S1);

  // The settle books the intent returned at the window start: a riding member's
  // intent must name the site it actually flew (the wing's), not its own plan.
  assert.equal(rider.intent && rider.intent.systemID, S1, "the riding intent names the wing's system");
  assert.equal(rider.wingSite && rider.wingSite.systemID, S1, "the composition reports the wing site");
  const wing = wingOf(h.composition, 202);
  assert.equal(wing.role, "combat");
  assert.equal(wing.centerID, CENTER_A);
  assert.deepEqual(wing.members.map((entry) => entry.characterID), [201, 202]);
});

test("R8 the wing center is the corp CENTER (basePlacement), not the member's home station", () => {
  const CENTER_C = 60_003_761;
  const HOME_OTHER = 60_003_799;
  const members = [
    member(201, "miner", 60_003_760),
    member(202, "miner", HOME_OTHER),      // a different home station, same corp center
    member(203, "miner", 60_003_760),      // 201's home station, a different corp center
  ];
  const basePlacement = {
    baseOf: (row) => ({ stationID: Number(row.characterID) === 203 ? CENTER_C : CENTER_A, solarSystemID: HOME_SYSTEM }),
  };
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel, basePlacement });
  for (const id of [201, 202, 203]) openWindow(rows, id, 1);
  for (const id of [201, 202, 203]) assert.equal(startMiner(h.composition, h.membersById, rows, id).success, true);

  // 201 and 202 share the corp center (their home stations differ): one wing.
  assert.equal(h.flights.get(201).flightID, "corp_wing:201");
  assert.deepEqual(h.flights.get(201).actorIDs, [201, 202]);
  // 203 lives at 201's home station but at another corp center: solo.
  assert.equal(h.flights.get(203).flightID, "corp:203", "a different corp center never joins");
  assert.equal(wingOf(h.composition, 202).centerID, CENTER_A);
});

test("R9 one window-start wave reads the member list once and each member row once (O(N), not O(N^2))", () => {
  const ids = [201, 202, 203, 204, 205, 206];
  const members = ids.map((id) => member(id, "miner", CENTER_A));
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  for (const id of ids) openWindow(rows, id, 1);
  for (const id of ids) assert.equal(startMiner(h.composition, h.membersById, rows, id).success, true);

  // Six same-corp windows open in ONE wave: pinned reads. One member list, and
  // no per-peer rescan at a later start (the base head did 6 lists + 42 row
  // reads). 20 = the six window-start ensures + the first scan's five peers +
  // nine wing-module form/view reads (the module re-reads the lead row it
  // writes) - linear in the wave, never N per starting member.
  assert.equal(h.reads.listMembers, 1, "one member list per wave");
  assert.equal(h.reads.getSimulation, 20, "linear reads: 6 ensures + 5 peers + 9 wing-module views");
  assert.equal(h.flights.get(201).actorIDs.length, 4, "the wave still forms the 4-ship wing");
});

test("R10 (RV-87 69) a combat member whose window plan is a MISSION never rides a wing: its own mission flight runs", () => {
  const S1 = HOME_SYSTEM;
  const S2 = 30_000_144;
  const S3 = 30_000_145;
  const missionPlan = (systemID) => ({ activity: "ratting", systemID, mission: { level: 2, agentID: 3_000_001 } });
  const ratPlan = (systemID) => ({ activity: "ratting", systemID });
  const cases = [
    // [label, plan of 201 (first to start), plan of 202 (second)]
    ["the CALLER has the mission plan", ratPlan(S1), missionPlan(S2)],
    ["the PEER has the mission plan", missionPlan(S1), ratPlan(S2)],
    ["activity 'mission' is excluded the same way", { activity: "mission", systemID: S1 }, ratPlan(S2)],
  ];
  for (const [label, plan1, plan2] of cases) {
    const members = [member(201, "combat", CENTER_A), member(202, "combat", CENTER_A)];
    const rows = new Map();
    const travel = { assign: [], divert: [], returnHome: [] };
    const h = build({ members, rows, travel });
    openWindow(rows, 201, 1, T0, T0 + WINDOW_MS, plan1);
    openWindow(rows, 202, 1, T0, T0 + WINDOW_MS, plan2);
    const first = startRole(h.composition, h.membersById, rows, 201, plan1.systemID);
    const second = startRole(h.composition, h.membersById, rows, 202, plan2.systemID);
    assert.equal(first.success, true, label);
    assert.equal(second.success, true, label);
    assert.notEqual(second.riding, true, `${label}: the second pilot does not ride`);
    assert.equal(first.riding === true, false, label);
    assert.equal(h.flights.get(201).flightID, "corp:201", `${label}: 201 flies solo`);
    assert.equal(h.flights.get(202).flightID, "corp:202", `${label}: 202 flies solo`);
    assert.ok(!wingOf(h.composition, 201), `${label}: no wing exists`);
    // Each pilot's OWN journey to its own planned system (the mission flight).
    assert.deepEqual(travel.assign.map((entry) => entry.flightID).sort(), ["corp:201", "corp:202"], label);
    const dest = new Map(travel.assign.map((entry) => [entry.flightID, entry.spec.destination.systemID]));
    assert.equal(dest.get("corp:201"), plan1.systemID, label);
    assert.equal(dest.get("corp:202"), plan2.systemID, label);
  }

  // Two mission pilots: both solo as well.
  const members = [member(201, "combat", CENTER_A), member(202, "combat", CENTER_A)];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  openWindow(rows, 201, 1, T0, T0 + WINDOW_MS, missionPlan(S2));
  openWindow(rows, 202, 1, T0, T0 + WINDOW_MS, missionPlan(S3));
  assert.notEqual(startRole(h.composition, h.membersById, rows, 201, S2).riding, true);
  assert.notEqual(startRole(h.composition, h.membersById, rows, 202, S3).riding, true);
  assert.deepEqual(travel.assign.map((entry) => entry.flightID).sort(), ["corp:201", "corp:202"]);

  // A mission pilot beside two NON-mission pilots: the two still wing, the
  // mission pilot flies its own mission.
  const trio = [member(201, "combat", CENTER_A), member(202, "combat", CENTER_A), member(203, "combat", CENTER_A)];
  const rows3 = new Map();
  const travel3 = { assign: [], divert: [], returnHome: [] };
  const h3 = build({ members: trio, rows: rows3, travel: travel3 });
  openWindow(rows3, 201, 1, T0, T0 + WINDOW_MS, ratPlan(S1));
  openWindow(rows3, 202, 1, T0, T0 + WINDOW_MS, missionPlan(S3));
  openWindow(rows3, 203, 1, T0, T0 + WINDOW_MS, ratPlan(S2));
  startRole(h3.composition, h3.membersById, rows3, 201, S1);
  assert.notEqual(startRole(h3.composition, h3.membersById, rows3, 202, S3).riding, true, "the mission pilot flies solo");
  assert.equal(startRole(h3.composition, h3.membersById, rows3, 203, S2).riding, true, "the two non-mission pilots wing");
  assert.deepEqual(wingOf(h3.composition, 203).members.map((entry) => entry.characterID), [201, 203]);
  assert.equal(h3.flights.get(202).flightID, "corp:202");
});

// ===== Item 87 fixR8 (FINAL-87-R7 W + the join-path sweep) =====
// No corp miner or wing is ever pulled to a site it does not mine. The rows read
// the HULL snapshot (the flight's id, its members and the journey destination =
// system + anchor) right after the later start - never the pay, which stays on
// the member's own frozen plan. Every row has a mirror where the same site still
// joins (so a filter that drops everything is red).
const SYS_B = 30_000_144;
const plan = {
  ore: (spot, systemID = HOME_SYSTEM) => ({ activity: "mining", resourceFamily: "ore", systemID, beltID: spot }),
  ice: (spot, systemID = HOME_SYSTEM) => ({ activity: "mining", resourceFamily: "ice", systemID, siteID: spot }),
  gas: (spot, systemID = HOME_SYSTEM) => ({ activity: "mining", resourceFamily: "gas", systemID, siteID: spot }),
};
function hullOf(h, characterID) {
  const mover = h.flights.get(characterID);
  const journey = mover && mover.missionJourney;
  return {
    flightID: mover ? mover.flightID : null,
    members: mover ? mover.members.map((entry) => entry.characterID) : [],
    dest: journey ? { systemID: journey.destination.systemID, anchorID: journey.destination.anchorID } : null,
  };
}
const destOf = (planned) => ({
  systemID: planned.systemID, anchorID: Number(planned.siteID || planned.beltID),
});
function buildMiners(ids, plans, extra = {}) {
  const members = ids.map((id) => member(id, "miner", CENTER_A));
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel, ...extra });
  ids.forEach((id, index) => openWindow(rows, id, 1, T0, T0 + WINDOW_MS, plans[index]));
  return { h, rows, travel };
}
const startedBy = (ctx, id) => startMiner(ctx.h.composition, ctx.h.membersById, ctx.rows, id);

// W + M2 + kinds: a WHOLE flying wing (202,203 at plan `wingPlan`) and a LOWER-id
// lead (201, plan `leadPlan`) that starts later. Different site (other system, or
// the same system and another belt/site, ore/ice/gas in any mix): the wing flies
// on intact and the lead flies alone. The same site: one wing under the lead.
const SITE_CASES = [
  ["ore wing in another system, ice lead", plan.ore(BELT, SYS_B), plan.ice(5_400_001_200_001), false],
  ["ice wing, gas lead in the same system", plan.ice(5_400_001_200_000), plan.gas(6_550_000_120_001), false],
  ["gas wing, ore lead in the same system", plan.gas(6_550_000_120_002), plan.ore(BELT), false],
  ["ore wing on another belt of the SAME system (M2)", plan.ore(BELT + 1), plan.ore(BELT), false],
  ["ice wing on another site of the SAME system (M2)", plan.ice(5_400_001_200_000), plan.ice(5_400_001_200_001), false],
  ["ore wing, same belt", plan.ore(BELT), plan.ore(BELT), true],
  ["ice wing, same site", plan.ice(5_400_001_200_001), plan.ice(5_400_001_200_001), true],
  ["gas wing, same site", plan.gas(6_550_000_120_002), plan.gas(6_550_000_120_002), true],
];
for (const unitSize of [2, 1]) {
  for (const [label, wingPlan, leadPlan, same] of SITE_CASES) {
    const flyers = unitSize === 2 ? [202, 203] : [202];
    test(`R11 (fixR8 W/M2) ${unitSize === 2 ? "whole wing" : "solo peer"}: ${label} - ${same ? "joins the lead's wing" : "keeps flying its own site"}`, () => {
      const ids = [201, ...flyers];
      const ctx = buildMiners(ids, [leadPlan, ...flyers.map(() => wingPlan)]);
      for (const id of flyers) assert.equal(startedBy(ctx, id).success, true);
      const before = hullOf(ctx.h, 202);
      assert.deepEqual(before.dest, destOf(wingPlan), "the flyers fly to their own site");
      if (unitSize === 2) assert.equal(before.flightID, "corp_wing:202", "two flyers are one wing");
      const lead = startedBy(ctx, 201);
      assert.equal(lead.success, true);
      const w = hullOf(ctx.h, 202);
      const l = hullOf(ctx.h, 201);
      if (same) {
        assert.equal(w.flightID, "corp_wing:201", "the same site joins one wing under the lead");
        assert.deepEqual(w.members.slice().sort(), ids.slice().sort());
        assert.deepEqual(w.dest, destOf(leadPlan));
        for (const id of flyers) assert.equal(ctx.h.flights.get(id), ctx.h.flights.get(201), `${id} is on the lead's flight`);
      } else {
        assert.equal(w.flightID, unitSize === 2 ? "corp_wing:202" : "corp:202", `the flyers keep their own flight (${JSON.stringify(w)})`);
        assert.deepEqual(w.members.slice().sort(), flyers.slice().sort(), "the flyers' wing is not re-formed around the lead");
        assert.deepEqual(w.dest, destOf(wingPlan), `the flyers' hulls still fly to their own site (${JSON.stringify(w)})`);
        assert.equal(l.flightID, "corp:201");
        assert.deepEqual(l.members, [201]);
        assert.deepEqual(l.dest, destOf(leadPlan), "the lead flies to its own site");
        assert.notEqual(ctx.h.flights.get(202), ctx.h.flights.get(201));
      }
    });
  }
}

// C: more than 4 open miners. planWings cuts them into chunks of 4 by id; the
// lead of chunk 2 is the CALLER (205), a docked miner of a third site: the wing
// (206,207,208) already flying at the other site must not be re-formed under it.
test("R12 (fixR8 C) with 5+ open miners the caller that leads the SECOND chunk does not pull a flying wing to its site; same site still joins", () => {
  for (const same of [false, true]) {
    const ids = [201, 202, 203, 204, 205, 206, 207, 208];
    const S = plan.ore(BELT, SYS_B);
    const A = same ? S : plan.ice(5_400_001_200_001);
    const ctx = buildMiners(ids, ids.map((id) => (id === 205 ? A : S)));
    for (const id of [201, 202, 203, 204, 206, 207, 208]) assert.equal(startedBy(ctx, id).success, true);
    assert.deepEqual(hullOf(ctx.h, 206).members.sort(), [206, 207, 208], "a second wing of three flies at S");
    assert.equal(startedBy(ctx, 205).success, true);
    const first = hullOf(ctx.h, 201);
    assert.equal(first.flightID, "corp_wing:201", "chunk 1 untouched");
    assert.deepEqual(first.members.sort(), [201, 202, 203, 204]);
    const second = hullOf(ctx.h, 206);
    if (same) {
      assert.equal(second.flightID, "corp_wing:205", "the same site joins: one wing under the caller");
      assert.deepEqual(second.members.sort(), [205, 206, 207, 208]);
    } else {
      assert.equal(second.flightID, "corp_wing:206", `the flying wing stays (${JSON.stringify(second)})`);
      assert.deepEqual(second.members.sort(), [206, 207, 208]);
      assert.deepEqual(second.dest, destOf(S), "its hulls still fly to S");
      assert.deepEqual(hullOf(ctx.h, 205).dest, destOf(A), "the caller flies to its own site");
      assert.equal(hullOf(ctx.h, 205).flightID, "corp:205");
    }
  }
});

// Docked vs flying (the caller / the peer): a miner whose previous leg is still
// flying books its new window virtual (beginWindow: IN_TRANSIT) and finishes the
// leg. It is never the mover a wing forms around, and one flying HOME is never a
// candidate, so no hull is taken along on a leg to nowhere.
function putOnReturnLeg(h, characterID) {
  const mover = h.flights.ensure(h.membersById.get(characterID), T0);
  mover.missionJourney = {
    ownerID: `corp_work:${characterID}`, kind: "corp_work", status: "returning",
    destination: { systemID: HOME_SYSTEM, anchorID: CENTER_A }, systemIDs: [SYS_B, HOME_SYSTEM], cursor: 0,
  };
  mover.phase = "mission_transit";
  return mover;
}
test("R13 (fixR8 sweep) a CALLER whose last leg is still flying home forms no wing and takes no flying peer along", () => {
  const S = plan.ore(BELT, SYS_B);
  const ctx = buildMiners([201, 202], [S, S]);
  assert.equal(startedBy(ctx, 202).success, true);
  const leg = putOnReturnLeg(ctx.h, 201);
  const refused = startedBy(ctx, 201);
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "CORP_FLIGHT_IN_TRANSIT", "the window books virtual, the leg finishes");
  assert.equal(ctx.h.flights.get(201), leg, "201 keeps its own returning mover");
  assert.equal(leg.flightID, "corp:201");
  const peer = hullOf(ctx.h, 202);
  assert.equal(peer.flightID, "corp:202");
  assert.deepEqual(peer.dest, destOf(S), "202's hull still flies to its site");
});
test("R13b (fixR8 sweep) a PEER flying home with its next window open is no candidate: the later start neither rides it home nor leads it", () => {
  const S = plan.ore(BELT, SYS_B);
  const ctx = buildMiners([201, 202], [S, S]);
  const leg = putOnReturnLeg(ctx.h, 201);
  const started = startedBy(ctx, 202);
  assert.equal(started.success, true);
  assert.notEqual(started.riding, true, "202 does not ride the returning flight");
  assert.equal(ctx.h.flights.get(201), leg, "the returning flight is untouched");
  assert.equal(leg.flightID, "corp:201");
  const mine = hullOf(ctx.h, 202);
  assert.equal(mine.flightID, "corp:202");
  assert.deepEqual(mine.dest, destOf(S), "202 flies to the site it mines");
});

// Mission pilots never wing, in either role of the pair (the fixC3 rule, now
// pinned for the MINER path too): not as the caller (a flying wing stays intact),
// not as a flying peer (it is not absorbed by a later lower-id lead).
test("R14 (fixR8 sweep) a MISSION-planned miner never forms or joins a wing as caller or peer", () => {
  const S = plan.ore(BELT, SYS_B);
  const mission = { activity: "mission", systemID: HOME_SYSTEM, mission: { level: 2, agentID: 3_000_001 } };
  // caller with a mission plan, flying ore wing 202+203 stays intact
  const a = buildMiners([201, 202, 203], [mission, S, S]);
  startedBy(a, 202); startedBy(a, 203);
  const wingBefore = hullOf(a.h, 202);
  assert.equal(wingBefore.flightID, "corp_wing:202");
  startedBy(a, 201);
  assert.deepEqual(hullOf(a.h, 202), wingBefore, "the flying wing is untouched by a mission caller");
  assert.notEqual(a.h.flights.get(201), a.h.flights.get(202));
  // a flying mission peer is not absorbed by a later lower-id mining lead
  const b = buildMiners([201, 202], [S, mission]);
  const peer = b.h.flights.ensure(b.h.membersById.get(202), T0);
  peer.missionJourney = { ownerID: "corp_work:202", kind: "corp_mission", status: "outbound",
    destination: { systemID: HOME_SYSTEM, anchorID: 60_003_999 }, systemIDs: [HOME_SYSTEM], cursor: 0 };
  peer.phase = "mission_transit";
  startedBy(b, 201);
  assert.equal(b.h.flights.get(202), peer, "the mission peer keeps its own mover");
  assert.equal(peer.flightID, "corp:202");
  assert.equal(hullOf(b.h, 201).flightID, "corp:201");
});

// Role members (combat/explorer/logistics) are NOT filtered by site: by design
// the wing flies the lead's system and the settle books the WING's system
// (fixC2: bookedSystemID = wingSiteFor), so hull and booking agree. Pinned for a
// peer that was already flying when the lower-id lead started.
test("R15 (fixR8 sweep) a role peer already flying is carried to the lead's system AND booked there (hull = booking)", () => {
  const S1 = HOME_SYSTEM;
  const S2 = SYS_B;
  const members = [member(201, "combat", CENTER_A), member(202, "combat", CENTER_A)];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  openWindow(rows, 201, 1, T0, T0 + WINDOW_MS, { activity: "ratting", systemID: S1 });
  openWindow(rows, 202, 1, T0, T0 + WINDOW_MS, { activity: "ratting", systemID: S2 });
  assert.equal(startRole(h.composition, h.membersById, rows, 202, S2).success, true);
  assert.equal(startRole(h.composition, h.membersById, rows, 201, S1).success, true);
  assert.equal(h.flights.get(202).flightID, "corp_wing:201", "the peer is carried by the lead's wing");
  assert.equal(h.flights.get(202).missionJourney.destination.systemID, S1, "its hull flies to the lead's system");
  const booked = h.composition.wingSiteOf(202, { atMs: T0, corporationID: CORP });
  assert.equal(booked && booked.systemID, S1, "the settle books the wing's system (the one the hull flew to)");
});

// ===== Item 87 fixR9w (FINAL-87-R8 A + B + K2, and the wing lifecycle sweep) =====
// Every member of a wing keeps exactly ONE mover through any join / merge /
// leave, and a member that keeps flying keeps its JOURNEY (its hulls do not
// stop mid-flight): the flight follows the members (corpFlights.carryFlight).
// The rows read the mover maps and the journey, never the pay.
const KINDS = {
  ore: { role: "miner", plan: plan.ore(BELT, SYS_B), dest: { systemID: SYS_B, anchorID: BELT } },
  ice: { role: "miner", plan: plan.ice(5_400_001_200_001), dest: { systemID: HOME_SYSTEM, anchorID: 5_400_001_200_001 } },
  gas: { role: "miner", plan: plan.gas(6_550_000_120_002), dest: { systemID: HOME_SYSTEM, anchorID: 6_550_000_120_002 } },
  combat: { role: "combat", plan: { activity: "ratting", systemID: SYS_B }, dest: { systemID: SYS_B } },
};
function crewOf(kind, ids, extra = {}) {
  const k = KINDS[kind];
  const members = ids.map((id) => member(id, k.role, CENTER_A));
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel, ...extra });
  for (const id of ids) openWindow(rows, id, 1, T0, T0 + WINDOW_MS, k.plan);
  const start = (id) => (k.role === "miner"
    ? startMiner(h.composition, h.membersById, rows, id)
    : startRole(h.composition, h.membersById, rows, id, k.plan.systemID));
  // The one call the simulation makes when ANY role's window closes (settle).
  const end = (id, at = T0 + 5 * MINUTE) => h.composition.miner().endWindow(id, at);
  return { h, rows, travel, k, kind, start, end };
}
const moversHolding = (h, id) => h.flights.list().filter((mover) => mover.members.some((entry) => Number(entry.characterID) === id));
// Each id: exactly one mover (map and list agree), that mover carries the journey
// to the kind's site, owned by the mover's own work owner, and the saved lead row
// carries it too (a restart resumes it).
function assertFlying(ctx, ids, label) {
  for (const id of ids) {
    const mover = ctx.h.flights.get(id);
    assert.ok(mover, `${label}: ${id} has a mover`);
    const held = moversHolding(ctx.h, id);
    assert.equal(held.length, 1, `${label}: ${id} is on exactly one mover (${held.map((m) => m.flightID)})`);
    assert.equal(held[0], mover, `${label}: ${id}'s mapped mover is the one listed`);
    const journey = mover.missionJourney;
    assert.ok(journey, `${label}: ${id} keeps its journey (${mover.flightID}, phase ${mover.phase})`);
    assert.equal(journey.ownerID, `corp_work:${mover.characterID}`, `${label}: ${id}'s journey is owned by its mover's lead`);
    assert.equal(journey.destination.systemID, ctx.k.dest.systemID, `${label}: ${id} still flies to the site`);
    if (ctx.k.dest.anchorID) assert.equal(journey.destination.anchorID, ctx.k.dest.anchorID, `${label}: ${id} flies to the same anchor`);
    const saved = ctx.rows.get(Number(mover.characterID)).flight;
    assert.equal(saved.missionJourney && saved.missionJourney.ownerID, journey.ownerID, `${label}: the saved row carries ${id}'s journey`);
    assert.ok(mover.members.length <= 4, `${label}: never more than 4 on a flight`);
  }
}
const homeCalls = (ctx) => ctx.travel.returnHome.map((entry) => entry.flightID);

// A (FINAL-87-R8 A): a flying wing of 4 + 1 or 2 LOWER-id miners of the same site
// starting later. The chunk cut tears the flying wing down member by member;
// nobody ends up without a mover or without the journey.
for (const kind of Object.keys(KINDS)) {
  for (const joiners of [1, 2]) {
    test(`R16 (fixR9w A) ${kind}: a flying wing of 4 + ${joiners} lower-id joiner(s): every member keeps one mover and its journey`, () => {
      const flyers = joiners === 1 ? [202, 203, 204, 205] : [203, 204, 205, 206];
      const lows = joiners === 1 ? [201] : [201, 202];
      const ctx = crewOf(kind, [...lows, ...flyers]);
      for (const id of flyers) assert.equal(ctx.start(id).success, true);
      assert.equal(ctx.h.flights.get(flyers[0]).members.length, 4, "the four flyers are one wing");
      assertFlying(ctx, flyers, "before");
      for (const id of lows) assert.equal(ctx.start(id).success, true);
      assertFlying(ctx, [...lows, ...flyers], "after the joiners");
      assert.deepEqual(
        [...new Set(ctx.h.flights.list().flatMap((mover) => mover.members.map((entry) => entry.characterID)))].sort(),
        [...lows, ...flyers].sort(), "every member is on a flight, none twice");
    });
  }
}

// B (FINAL-87-R8 B): the wing LEAD's window ends first. The survivors keep flying
// on a mover WITH the journey (new lead = lowest id, or solo for the last one);
// the lead flies home on its own copy; each later window end does the same.
for (const kind of Object.keys(KINDS)) {
  for (const size of [2, 3, 4]) {
    test(`R17 (fixR9w B) ${kind}: wing of ${size}, windows end lead first: survivors keep their journey, each leaver flies home`, () => {
      const ids = Array.from({ length: size }, (_, index) => 201 + index);
      const ctx = crewOf(kind, ids);
      for (const id of ids) assert.equal(ctx.start(id).success, true);
      assert.equal(ctx.h.flights.get(201).flightID, "corp_wing:201");
      assertFlying(ctx, ids, "before");
      for (let index = 0; index < ids.length - 1; index += 1) {
        const leaving = ids[index];
        const rest = ids.slice(index + 1);
        ctx.end(leaving);
        assertFlying(ctx, rest, `after ${leaving} ended`);
        assert.equal(ctx.h.flights.get(rest[0]).flightID, rest.length > 1 ? `corp_wing:${rest[0]}` : `corp:${rest[0]}`);
        assert.equal(ctx.h.flights.get(rest[0]).phase !== "mission_returning", true, `the survivors do not fly home (${leaving} ended)`);
        assert.ok(homeCalls(ctx).includes(`corp:${leaving}`), `${leaving} flies home on its own flight`);
        assert.equal(ctx.h.flights.get(leaving).flightID, `corp:${leaving}`);
        assert.equal(ctx.h.flights.get(leaving).missionJourney.ownerID, `corp_work:${leaving}`, `${leaving}'s own journey`);
      }
      ctx.end(ids[ids.length - 1]);
      assert.deepEqual(homeCalls(ctx).sort(), ids.map((id) => `corp:${id}`).sort(), "everyone flew home exactly once");
    });
  }
}

// Leave with the lead staying (a rider's window ends first): the rest keep the
// wing and its journey; the rider flies home on its own copy.
for (const kind of Object.keys(KINDS)) {
  for (const [size, leaving] of [[2, 202], [4, 203], [4, 204]]) {
    test(`R18 (fixR9w sweep) ${kind}: wing of ${size}, rider ${leaving}'s window ends: the wing keeps flying, the rider flies home alone`, () => {
      const ids = Array.from({ length: size }, (_, index) => 201 + index);
      const ctx = crewOf(kind, ids);
      for (const id of ids) assert.equal(ctx.start(id).success, true);
      ctx.end(leaving);
      const rest = ids.filter((id) => id !== leaving);
      assertFlying(ctx, [...rest, leaving], "after the rider left");
      assert.equal(ctx.h.flights.get(201).flightID, rest.length > 1 ? "corp_wing:201" : "corp:201");
      assert.deepEqual(ctx.h.flights.get(201).members.map((entry) => entry.characterID).sort(), rest.sort());
      assert.deepEqual(homeCalls(ctx), [`corp:${leaving}`], "only the rider flies home");
      assert.equal(ctx.h.flights.get(leaving).flightID, `corp:${leaving}`);
    });
  }
}

// Hull loss (the production hook): a dead LEAD hands the flight to the survivors;
// a dead rider never carries anything.
for (const kind of ["ore", "combat"]) {
  for (const [size, dead] of [[2, 201], [4, 201], [4, 203]]) {
    test(`R19 (fixR9w sweep) ${kind}: wing of ${size}, ${dead === 201 ? "the LEAD" : "a rider"} ${dead} dies: the survivors keep flying with the journey`, () => {
      const ids = Array.from({ length: size }, (_, index) => 201 + index);
      const ctx = crewOf(kind, ids);
      for (const id of ids) assert.equal(ctx.start(id).success, true);
      const hook = createCorpWingLossHook({
        getComposition: () => ctx.h.composition,
        markHullLost: () => ({ success: true }),
        hullOf: () => ({ typeID: 602 }),
      });
      hook(ctx.h.flights.get(201), dead, T0 + 5 * MINUTE);
      const rest = ids.filter((id) => id !== dead);
      assertFlying(ctx, rest, "survivors");
      assert.equal(ctx.h.flights.get(dead) ? ctx.h.flights.get(dead).missionJourney && ctx.h.flights.get(dead).members.length > 1 : false, false,
        "the dead member is not on the survivors' flight");
      assert.equal(moversHolding(ctx.h, dead).filter((mover) => rest.some((id) => ctx.h.flights.get(id) === mover)).length, 0);
      assert.equal(ctx.h.composition.wings().get(rest[0]) ? ctx.h.composition.wings().get(rest[0]).losses.length : 1, 1, "the loss is kept once");
    });
  }
}

// An op draft: the drafted members leave and FLY ON (ops diverts a flying mover
// to the rally); the rest keep the wing's journey, for a drafted lead as well.
for (const kind of ["ore", "ice", "combat"]) {
  for (const drafted of [[201], [202], [201, 202], [201, 204]]) {
    test(`R20 (fixR9w sweep) ${kind}: op draft of ${drafted.join("+")} from a wing of 4: drafted members fly on, the rest keep the journey`, () => {
      const ids = [201, 202, 203, 204];
      const ctx = crewOf(kind, ids);
      for (const id of ids) assert.equal(ctx.start(id).success, true);
      const bridge = createCorpWingsBridge(() => ctx.h.composition);
      assert.equal(bridge.breakForOp(drafted, { opID: 77, atMs: T0 + MINUTE }).success, true);
      assertFlying(ctx, ids, "after the draft");
      for (const id of drafted) {
        assert.equal(ctx.h.flights.get(id).flightID, `corp:${id}`, `${id} flies its own flight to the rally`);
        assert.equal(ctx.h.flights.get(id).opID, null, "the claim is ops' to make");
      }
      const rest = ids.filter((id) => !drafted.includes(id));
      assert.equal(ctx.h.flights.get(rest[0]).flightID, rest.length > 1 ? `corp_wing:${rest[0]}` : `corp:${rest[0]}`);
    });
  }
}

// Restart: the carried flights are on the saved rows - a fresh engine over the
// same rows rebuilds every survivor's flight WITH its journey.
test("R21 (fixR9w sweep) restart after a lead hand-over: every member's flight and journey come back from the rows", () => {
  const ids = [201, 202, 203, 204];
  const ctx = crewOf("ore", ids);
  for (const id of ids) assert.equal(ctx.start(id).success, true);
  ctx.end(201);
  const members = ctx.h.membersById;
  const engine2 = createCorpFlights({
    ownerPorts: {}, createTravel: () => ({ journeys: {} }),
    getMember: (id) => members.get(Number(id)) || null,
    readRow: (id) => ctx.rows.get(Number(id)) || null,
    saveRow: (row) => { ctx.rows.set(Number(row.characterID), broadcast(row)); return { success: true }; },
    identity: {}, now: () => T0 + 10 * MINUTE,
  });
  for (const id of [201, 202, 203, 204]) {
    const mover = engine2.ensure(members.get(id), T0 + 10 * MINUTE);
    assert.ok(mover.missionJourney, `${id} resumes its journey after a restart (${mover.flightID})`);
    assert.equal(mover.missionJourney.ownerID, `corp_work:${mover.characterID}`);
  }
  assert.equal(engine2.get(202), engine2.get(203));
  assert.equal(engine2.get(202).flightID, "corp_wing:202");
  assert.notEqual(engine2.get(201), engine2.get(202));
  engine2.stop();
});

// Hulls: the real production adopt() records which actor each hull belongs to; a
// lead hand-over / a leaver takes exactly ITS hulls, the counter follows the
// flights, and a solo flight that a join drops removes its hull (no orphan).
function drawHulls(ctx, leadID, firstEntityID = 9000) {
  const mover = ctx.h.flights.get(leadID);
  const spawned = mover.actorIDs.map((id, index) => ({ entity: { itemID: firstEntityID + index, ownerID: 0 } }));
  assert.equal(ctx.h.flights._testing.hulls.adopt(null, mover, { data: { spawned } },
    { actors: mover.actorIDs.map((characterID) => ({ characterID })) }), true);
  return mover;
}
test("R22 (fixR9w hulls) a lead hand-over moves each survivor's hull to the survivors' flight, the leaver keeps its own, counter unchanged", () => {
  const ids = [201, 202, 203, 204];
  const ctx = crewOf("ore", ids);
  for (const id of ids) assert.equal(ctx.start(id).success, true);
  drawHulls(ctx, 201, 9000);
  const hulls = ctx.h.flights._testing.hulls;
  assert.equal(hulls.counts().total, 4);
  ctx.end(201);
  assert.deepEqual(ctx.h.flights.get(201).entityIDs, [9000], "the leaver keeps ITS hull (and flies home with it)");
  assert.deepEqual(ctx.h.flights.get(202).entityIDs, [9001, 9002, 9003], "the survivors keep theirs");
  assert.equal(ctx.h.flights.get(202).materialized, true);
  assert.equal(ctx.h.flights.get(201).materialized, true);
  assert.equal(hulls.counts().total, 4, "four hulls in space, counted once each");
  // A rider leaves the survivors' wing: it takes its own hull.
  ctx.end(203);
  assert.deepEqual(ctx.h.flights.get(203).entityIDs, [9002]);
  assert.deepEqual(ctx.h.flights.get(202).entityIDs, [9001, 9003]);
  assert.equal(hulls.counts().total, 4);
});
test("R23 (fixR9w hulls) a flying member that a join drops from its own flight leaves no orphan hull behind", () => {
  const removed = [];
  const ids = [201, 202];
  const ctx = crewOf("ore", ids, { ownerPorts: { cleanupEntity: (itemID) => removed.push(itemID) } });
  assert.equal(ctx.start(202).success, true);
  drawHulls(ctx, 202, 9100);
  assert.equal(ctx.start(201).success, true);
  assert.deepEqual(removed, [9100], "202's old solo hull is removed when it joins 201's wing");
  assert.equal(ctx.h.flights._testing.hulls.counts().total, 0, "and no counter is left behind");
  assertFlying(ctx, ids, "after the join");
});

// K2 (FINAL-87-R8 K2): "repeat until stable" in dropForeignSites. TWO foreign units
// (another site each) and a LOWER-id lead: both must keep their own flight. A
// single pass drops one and absorbs the other (variant W).
for (const [label, units] of [
  ["two solo flyers at two other sites", [[202, plan.ore(BELT + 1, SYS_B)], [203, plan.ice(5_400_001_200_001)]]],
  ["a flying wing at one site + a solo flyer at another", [[202, plan.ore(BELT + 1, SYS_B)], [203, plan.ore(BELT + 1, SYS_B)], [204, plan.gas(6_550_000_120_002)]]],
]) {
  test(`R24 (fixR9w K2) two foreign units + a lower-id lead (${label}): both keep their own flight`, () => {
    const ids = [201, ...units.map(([id]) => id)];
    const ctx = buildMiners(ids, [plan.ore(BELT), ...units.map(([, planned]) => planned)]);
    // The flyers start in an order that keeps them from wing-ing with each other
    // (the caller is never dropped): last first.
    for (const [id] of [...units].reverse()) assert.equal(startedBy(ctx, id).success, true);
    const before = Object.fromEntries(units.map(([id]) => [id, hullOf(ctx.h, id)]));
    assert.equal(startedBy(ctx, 201).success, true);
    for (const [id, planned] of units) {
      const now = hullOf(ctx.h, id);
      assert.equal(now.flightID, before[id].flightID, `${id} keeps its flight (${JSON.stringify(now)})`);
      assert.deepEqual(now.members, before[id].members);
      assert.deepEqual(now.dest, destOf(planned), `${id}'s hull still flies to its own site`);
      assert.ok(!now.members.includes(201), `${id} is not on the lead's flight`);
    }
    assert.deepEqual(hullOf(ctx.h, 201).members, [201], "the lead flies alone");
    assert.deepEqual(hullOf(ctx.h, 201).dest, destOf(plan.ore(BELT)));
  });
}

// Hull COUNTER (coord SCOPE ADD, real-boot proof r11: total 63 while 50 hulls were
// drawn, total 50 after all home): at every step the counter equals the hulls the
// materialized movers really hold, and it is 0 once every flight is home.
const drawnHulls = (ctx) => ctx.h.flights.list()
  .filter((mover) => mover.materialized === true)
  .reduce((sum, mover) => sum + mover.entityIDs.length, 0);
const countedHulls = (ctx) => ctx.h.flights._testing.hulls.counts().total;
test("R25 (fixR9w hull counter) solo flyers absorbed into a wing, wing handed over, everyone home: counter == drawn hulls at each step, 0 at the end", () => {
  const removed = [];
  const ids = [201, 202, 203, 204, 205, 206];
  const ctx = crewOf("ore", ids, { ownerPorts: { cleanupEntity: (itemID) => removed.push(itemID) } });
  const step = (label) => assert.equal(countedHulls(ctx), drawnHulls(ctx), `${label}: counter ${countedHulls(ctx)} vs drawn ${drawnHulls(ctx)}`);
  // Three solo flyers at three other belts draw their hulls.
  const flyers = [[204, BELT + 1], [205, BELT + 2], [206, BELT + 3]];
  for (const [id, belt] of [...flyers].reverse()) { // last first: the caller is never dropped, so they must not wing
    ctx.rows.get(id).flight.windowIntent.planned = plan.ore(belt, SYS_B);
    assert.equal(ctx.start(id).success, true);
    drawHulls(ctx, id, 9200 + id);
    step(`solo ${id} drawn`);
  }
  assert.equal(countedHulls(ctx), 3);
  // A same-belt wing of 201+202+203 forms and draws; no solo flyer was absorbed here.
  for (const id of [201, 202, 203]) assert.equal(ctx.start(id).success, true);
  drawHulls(ctx, 201, 9300);
  step("wing drawn");
  // A solo flyer that IS absorbed (same belt as the wing): its hull is removed, not left counted.
  ctx.rows.get(206).flight.windowIntent.planned = plan.ore(BELT, SYS_B);
  const before = countedHulls(ctx);
  ctx.h.wings = ctx.h.composition.wings();
  ctx.h.wings.form([201, 202, 203, 206].map((id) => ({ characterID: id, role: "miner", centerID: CENTER_A, serial: 1 })), { role: "miner", centerID: CENTER_A });
  step("206 absorbed into the wing");
  assert.ok(countedHulls(ctx) < before + 1, "the absorbed solo hull is not counted twice");
  assert.ok(removed.includes(9200 + 206), "the absorbed solo hull was removed");
  // Lead hand-over and a rider leaving keep the counter honest.
  ctx.end(201);
  step("lead left");
  ctx.end(202);
  step("rider left");
  // Everyone home: every mover's hulls are cleaned the way the journey's dock does.
  for (const mover of ctx.h.flights.list()) if (mover.materialized === true) ctx.h.flights._testing.hulls.cleanup(mover);
  assert.equal(countedHulls(ctx), 0, "no hull is counted once everyone is home");
  assert.equal(drawnHulls(ctx), 0);
});

test("R26 (fixR9w hull counter) a lone flight forgotten through leaveWing takes its hull and counter with it", () => {
  const removed = [];
  const ctx = crewOf("ore", [201], { ownerPorts: { cleanupEntity: (itemID) => removed.push(itemID) } });
  assert.equal(ctx.start(201).success, true);
  drawHulls(ctx, 201, 9500);
  assert.equal(countedHulls(ctx), 1);
  assert.equal(ctx.h.flights.leaveWing(201).success !== false, true);
  assert.equal(ctx.h.flights.get(201), null, "the forgotten flight is unmapped");
  assert.deepEqual(removed, [9500]);
  assert.equal(countedHulls(ctx), 0);
});

test("R27 (fixR9w sweep) a rider that leaves the wing at ITS OWN window start flies its own plan - it takes no copy of the wing's journey", () => {
  const S = plan.ore(BELT, SYS_B);
  const own = plan.ore(BELT + 1, SYS_B);
  const ctx = buildMiners([201, 202], [S, S]);
  assert.equal(startedBy(ctx, 201).success, true);
  assert.equal(startedBy(ctx, 202).riding, true, "202 rides the wing");
  // 202's frozen plan is another belt: the simulation sends it out of the wing (fixR6 X1).
  ctx.rows.get(202).flight.windowIntent.planned = own;
  const left = ctx.h.composition.miner().leaveWing({
    member: ctx.h.membersById.get(202), row: ctx.rows.get(202), intent: ctx.rows.get(202).flight.windowIntent, at: T0,
  });
  assert.equal(left.success, true, JSON.stringify(left));
  assert.deepEqual(hullOf(ctx.h, 202).dest, destOf(own), "202's hull flies its own plan");
  assert.equal(hullOf(ctx.h, 202).flightID, "corp:202");
  assert.deepEqual(hullOf(ctx.h, 201).dest, destOf(S), "the lead keeps flying to the wing's site");
  assert.equal(moversHolding(ctx.h, 202).length, 1);
  assert.equal(moversHolding(ctx.h, 201).length, 1);
});
