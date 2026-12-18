"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createExpeditions, maxExpeditionsPerFaction } =
  require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
const custody = require("../src/space/npc/ambientTraffic/livingFlightAssignments");
const meeting = require("../src/_secondary/empireMiningRendezvous");

function fixture(size = 12) {
  let state = require("../src/space/npc/ambientTraffic/livingUniverseState").buildDefaultState();
  state.createdAtMs = 1;
  state.corporateTerritories = { corporations: [
    { corporationID: 10, factionID: 500003, specialty: "mining" },
    { corporationID: 20, factionID: 500003, specialty: "security" },
    { corporationID: 30, factionID: 500001, specialty: "security" },
  ] };
  const graph = new Map(Array.from({ length: size }, (_, i) => [i + 1, [i, i + 2].filter(id => id >= 1 && id <= size)]));
  const anchors = (system, item = system * 100) => ({ itemID: item, kind: "station", position: { x: system * 10000, y: 1, z: 1 } });
  const gate = (a, b) => graph.get(a)?.includes(b) ? { ...anchors(a, 100000 + a * 100 + b), kind: "stargate" } : null;
  const homes = new Map();
  function add(id, family, system) {
    const actorID = id + ":pilot";
    state.actors[actorID] = { actorID, flightID: id, role: family, currentSystemID: system };
    homes.set(id, system);
    return state.flights[id] = { flightID: id, family, homeCorporationID: family === "miner" ? 10 : 20,
      homeFactionID: 500003, rung: 3, tier: "experienced", phase: "docked", currentSystemID: system,
      operationalBaseStationID: system * 100, actorIDs: [actorID], routeID: id, currentNodeIndex: 0, direction: 1 };
  }
  add("miner", "miner", 1); add("escort", "escort", 6);
  const journeys = createMissionJourneys({ getFlight: id => state.flights[id],
    getRoute: id => ({ systemIDs: [homes.get(id)] }), getSpaceRuntime: () => ({}),
    getPath: (a, b, f) => permission.route(f, a, b), getGate: gate,
    getAnchor: anchors, getHomeAnchor: f => anchors(homes.get(f.flightID)),
    getOrigin: f => anchors(homes.get(f.flightID)), liveOrigin: () => null,
    sync() {}, mark() {}, schedule() {}, capture() {}, detachRoaming() {},
    cleanup(f) { f.materialized = false; }, pinned: () => false, observed: () => false,
    estimate: () => 1000, transitMs: () => 1000, resume() {},
  });
  let work = 0, mined = 0;
  const d = { state: () => state, world: {}, journeys, mark() {},
    supplied: f => !f.unfit && f.lastMissionJourney?.status !== "lost",
    plan: (_world, _faction, from, to) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + i * Math.sign(to - from)),
    meetingGraph: () => graph, meetingAllowed: () => true, meetingSearchVisit: () => { work++; },
    meetingPoint: (miner, systems) => ({ systemID: miner.currentSystemID,
      anchorID: systems.length > 1 ? gate(miner.currentSystemID, systems[1]).itemID : miner.operationalBaseStationID }),
    site: systemID => ({ systemID, anchorID: systemID * 100 + 50 }), holdUnits: () => 0, clearCargo() {},
    workDurationMs: () => 1000, beginMining() { mined++; }, mine: (_f, _site, _now, done) => done, deposit: () => true };
  let operations = createExpeditions(d), clock = 1;
  return { get state() { return state; }, get operations() { return operations; }, journeys, d, graph, add,
    get work() { return work; }, get mined() { return mined; },
    claim: (now = 1, extra = {}) => operations.claim({ missionID: "request", corporationID: 10,
      systemID: 3, typeID: 1229, requestedUnits: 100, nowMs: now, ...extra }),
    tick(now = clock) { clock = now + 1000; for (const f of Object.values(state.flights)) journeys.tick({}, f, now); operations.tick(now); },
    until(predicate, limit = 100) { for (let i = 0; !predicate() && i < limit; i++) this.tick(); assert.ok(predicate()); },
    reload(saved = state) { state = structuredClone(saved); operations = createExpeditions(d);
      for (const f of Object.values(state.flights)) journeys.recover(f, clock); },
  };
}

test("a remote escort travels while its miner stays docked and reserved, then both meet before departure", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  const miner = f.state.flights.miner, escort = f.state.flights.escort;
  assert.equal(miner.phase, "docked"); assert.equal(miner.missionJourney, undefined);
  assert.equal(custody.unreserved(miner), false); assert.equal(f.operations.report("miner").data.relocating, true);
  assert.equal(meeting.authority.holdDeparture(miner, 2), true); assert.equal(miner.phase, "docked");
  assert.deepEqual(escort.missionJourney.systemIDs, [6, 5, 4, 3, 2, 1]);
  assert.equal(f.claim(2, { missionID: "another" }).success, false);
  for (let now = 1; escort.currentSystemID !== 1; now += 1000) {
    f.tick(now);
    if (escort.currentSystemID !== 1) { assert.equal(miner.phase, "docked"); assert.equal(miner.missionJourney, undefined); }
  }
  assert.equal(miner.lowsecExpedition.status, "forming"); assert.equal(miner.phase, "mission_waiting");
  assert.equal(miner.missionJourney.destination.anchorID, escort.missionJourney.destination.anchorID);
  assert.equal(f.mined, 0);
  f.until(() => miner.lowsecExpedition.status === "outbound");
  assert.equal(miner.currentSystemID, 1); assert.equal(escort.currentSystemID, 1);
  assert.deepEqual(miner.missionJourney.systemIDs, [1, 2, 3]);
  assert.deepEqual(escort.missionJourney.systemIDs, [1, 2, 3]);
  assert.equal(miner.missionJourney.home.systemID, 1); assert.equal(escort.missionJourney.home.systemID, 6);
});

test("the nearest free supplied escort wins over earlier, busy, unfit and foreign wings", () => {
  const f = fixture(); f.add("nearest", "escort", 3);
  f.add("unfit", "escort", 2).unfit = true;
  f.add("busy", "escort", 1).missionID = "someone-else";
  f.add("foreign", "escort", 1).homeCorporationID = 30;
  assert.equal(f.claim().success, true);
  assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "nearest");
  assert.deepEqual(f.state.flights.nearest.missionJourney.systemIDs, [3, 2, 1]);
  assert.equal(f.state.flights.escort.missionJourney, undefined);
});

test("a shorter illegal road never wins over the nearest legal escort", () => {
  const f = fixture(); f.graph.set(1, [2, 4]); f.graph.set(4, [1, 5]);
  f.d.meetingAllowed = (_faction, id) => id !== 2;
  f.add("illegal", "escort", 3);
  assert.equal(f.claim().success, true);
  assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "escort");
  assert.deepEqual(f.state.flights.escort.missionJourney.systemIDs, [6, 5, 4, 1]);
});

test("tier 4 request wings wait for and depart with their remote escort", () => {
  const f = fixture(); f.state.flights.miner.rung = 4; f.state.flights.miner.tier = "specialist";
  assert.equal(f.claim().success, true); assert.equal(f.state.flights.miner.phase, "docked");
  f.until(() => f.state.flights.miner.lowsecExpedition.status === "outbound");
  assert.equal(f.state.flights.miner.missionJourney.kind, "mining_expedition");
});

test("combat loss on the meeting journey calls the nearest replacement while the miner stays docked", () => {
  const f = fixture(); assert.equal(f.claim().success, true); f.tick(); f.reload();
  const first = f.state.flights.escort; first.missionJourney.casualties = [...first.actorIDs];
  f.add("replacement", "escort", 4); f.add("farther", "escort", 8); f.tick();
  assert.equal(first.lastMissionJourney.status, "lost");
  assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "replacement");
  assert.equal(f.state.flights.miner.phase, "docked"); assert.equal(f.state.flights.miner.missionJourney, undefined);
  assert.deepEqual(f.state.flights.replacement.missionJourney.systemIDs, [4, 3, 2, 1]);
});

test("escort loss before the common-point handoff redocks the forming miner and calls a replacement", () => {
  const f = fixture(); f.claim(); f.until(() => f.state.flights.miner.lowsecExpedition.status === "forming");
  const miner = f.state.flights.miner;
  assert.equal(miner.lowsecExpedition.tripStartedAtMs, undefined);
  f.add("replacement", "escort", 12);
  f.state.flights.escort.missionJourney.casualties = [...f.state.flights.escort.actorIDs]; f.tick();
  assert.equal(miner.lowsecExpedition.status, "rendezvous"); assert.equal(miner.lowsecExpedition.meetingReturn, true);
  assert.equal(miner.lowsecExpedition.escortFlightID, "replacement"); assert.equal(f.mined, 0);
  f.reload();
  f.until(() => f.state.flights.miner.phase === "docked");
  assert.equal(custody.unreserved(f.state.flights.miner), false); assert.equal(f.mined, 0);
  f.until(() => f.state.flights.miner.lowsecExpedition.status === "outbound");
  assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "replacement");
});

test("no escort leaves the request unclaimed, and loss without a replacement releases a docked miner", () => {
  const empty = fixture(); delete empty.state.flights.escort;
  assert.equal(empty.claim().errorMsg, "NO_AVAILABLE_ESCORT"); assert.equal(empty.state.flights.miner.lowsecExpedition, undefined);
  assert.equal(custody.unreserved(empty.state.flights.miner), true);
  const f = fixture(); f.claim(); f.tick();
  f.state.flights.escort.missionJourney.casualties = [...f.state.flights.escort.actorIDs]; f.tick();
  assert.equal(f.state.flights.miner.lowsecExpedition.status, "cancelled");
  assert.equal(f.state.flights.miner.lowsecExpedition.returnReason, "NO_REACHABLE_SUPPLIED_ESCORT");
  assert.equal(custody.unreserved(f.state.flights.miner), true); assert.equal(f.state.flights.miner.phase, "docked");
  assert.equal(permission.owned(f.state.flights.miner), null, "a cancelled meeting cannot retain expedition route authority");
  assert.equal(f.operations.report("miner").data.delivered, true, "the request can replan without striking off an unvisited belt");
});

test("withdrawal frees a waiting miner and preserves the escort's unfinished gate crossing on return", () => {
  const f = fixture(); f.claim(); f.tick(1); f.tick(1001);
  const escort = f.state.flights.escort, due = escort.missionJourney.dueAtMs;
  assert.equal(f.operations.release("miner", "request", 1501), true);
  assert.equal(custody.unreserved(f.state.flights.miner), true); assert.equal(f.state.flights.miner.phase, "docked");
  assert.equal(f.state.flights.miner.lowsecExpedition.returnReason, "cancelled");
  assert.equal(permission.owned(f.state.flights.miner), null);
  assert.equal(escort.missionJourney.pending.returning, true); assert.equal(escort.missionJourney.dueAtMs, due);
  f.until(() => escort.lowsecExpedition.status === "complete"); assert.equal(escort.currentSystemID, 6);
});

test("the faction cap is idle + four request convoys: twelve at the shipped idle eight, the thirteenth waits", () => {
  const f = fixture(14); delete f.state.flights.escort;
  const total = maxExpeditionsPerFaction();
  assert.equal(total, 12, "the shipped setting: eight idle trips plus four request trips");
  for (let i = 0; i <= total; i++) { f.add(`m-${i}`, "miner", 1); f.add(`e-${i}`, "escort", 1); }
  for (let i = 0; i < total; i++) assert.equal(f.claim(1, { missionID: `request-${i}`, systemID: i + 3 }).success, true);
  const active = Object.values(f.state.flights).filter(row => row.family === "miner" && row.lowsecExpedition?.status === "outbound");
  assert.equal(active.length, total); assert.ok(active.every(row => row.missionJourney));
  assert.equal(f.claim(1, { missionID: "thirteenth", systemID: 10 }).errorMsg, "EXPEDITION_LIMIT",
    "one more than idle + four is refused");
  const pirates = require("../src/_secondary/pirateMiningSupply");
  let behind = false;
  const pirateTargets = pirates.createMiningSupply({ shortfalls: () => [{ factionID: 500020,
    measuredSupplyBehindUse: behind }], corridor: () => null });
  const pirate = { homeFactionID: 500020, homeCorporationID: 30, currentSystemID: 1, pirateMining: { resource: "ore" } };
  // Owner decision, 14 Oct 2026: pirate trip caps are removed; the empire faction trip cap above stays.
  assert.equal(pirateTargets([pirate], 0, new Map([[500020, 40]])).attempts[0].blocker, "NO_ADMITTED_SITE");
  behind = true;
  // Owner decision, 14 Oct 2026: measured deficits also retain the real corridor requirement.
  assert.equal(pirateTargets([pirate], 0, new Map([[500020, 40]])).attempts[0].blocker, "NO_ADMITTED_SITE");
});

test("pairing, a travelling escort, the waiting miner and form-up survive actual population save/reload", () => {
  const f = fixture(); f.claim(); f.tick(1); f.tick(1001);
  const storage = require("../src/space/npc/ambientTraffic/livingUniverseState");
  function saveAndReload() {
    const before = JSON.parse(JSON.stringify(f.state.flights));
    assert.equal(storage.writeState({ ...f.state, updatedAtMs: Date.now() }).success, true);
    assert.equal(storage.flushDurably().success, true);
    const database = require("../src/gameStore"), sqlite = require("../src/gameStore/sqliteStore");
    assert.equal(database.flushTableSync("npcRuntimeState").success, true);
    const child = require("node:child_process").spawnSync(process.execPath, ["-e", `
      const sqlite = require(process.argv[1]);
      sqlite.init(process.argv[2], { readOnly: true });
      const table = sqlite.loadExistingTableObject("npcRuntimeState");
      // b29 L11 2c: a flight is its main row plus its cold sibling row; coldRev is storage bookkeeping.
      const cold = table.livingUniverseFlightsColdV1 || {};
      const flights = {};
      for (const [id, row] of Object.entries(table.livingUniverseFlightsV2)) {
        flights[id] = { ...row, ...(cold[id] || {}) };
        delete flights[id].coldRev;
      }
      process.stdout.write(JSON.stringify(flights));
      sqlite.close();
    `, require.resolve("../src/gameStore/sqliteStore"), sqlite.getDatabasePath()], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), before, "another process sees the durable pair and both journeys");
    f.reload(storage.readState()); assert.deepEqual(f.state.flights, before);
  }
  saveAndReload();
  assert.equal(f.state.flights.miner.phase, "docked"); assert.equal(custody.unreserved(f.state.flights.miner), false);
  assert.equal(f.state.flights.escort.missionJourney.home.systemID, 6);
  f.until(() => f.state.flights.miner.lowsecExpedition.status === "forming"); saveAndReload();
  f.until(() => f.state.flights.miner.lowsecExpedition.status === "outbound");
  assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "escort");
});

test("a remote escort covers the miner's whole return and becomes available at the miner's home", () => {
  const f = fixture(); f.claim(); f.until(() => f.state.flights.miner.lowsecExpedition.status === "mining");
  const miner = f.state.flights.miner, escort = f.state.flights.escort;
  f.operations.release("miner", "request", 30001);
  f.tick(31001);
  assert.deepEqual(escort.missionJourney.systemIDs, [3, 2, 1], "an overlapping meeting road cannot take the escort home early");
  assert.equal(escort.lowsecExpedition.escortHomebound, false);
  f.until(() => miner.phase === "docked"); assert.equal(miner.currentSystemID, 1);
  assert.equal(escort.lowsecExpedition.status, "complete", "owner #298: an arrived escort is free once its miner is home");
  f.until(() => escort.lowsecExpedition.status === "complete"); assert.equal(escort.currentSystemID, 1);
  assert.equal(meeting.standby(escort), true); assert.equal(escort.missionJourney.home.systemID, 6);
  assert.equal(custody.unreserved(escort, { handoffOwnerID: escort.missionJourney.ownerID }), true);
});

test("a faster miner finishing or accepting new work cannot strand its old escort outside the meeting road", () => {
  const f = fixture(); f.graph.set(1, [2, 4]); f.graph.set(4, [1, 5]);
  f.claim(); f.until(() => f.state.flights.miner.lowsecExpedition.status === "mining");
  const miner = f.state.flights.miner, escort = f.state.flights.escort;
  assert.deepEqual(escort.lowsecExpedition.rendezvousSystemIDs, [6, 5, 4, 1]);
  f.operations.release("miner", "request", 30001);
  for (let now = 31001; miner.missionJourney && now < 60001; now += 1000) f.journeys.tick({}, miner, now);
  assert.equal(miner.phase, "docked"); f.operations.tick(60001);
  assert.equal(miner.lowsecExpedition.status, "complete");
  assert.equal(escort.lowsecExpedition.escortHomebound, false);
  assert.equal(escort.lowsecExpedition.lastError, undefined);
  miner.lowsecExpedition = { ownerID: "another", status: "outbound" };
  f.until(() => escort.lowsecExpedition.status === "complete");
  assert.equal(escort.currentSystemID, 1); assert.equal(meeting.standby(escort), true);
});

test("a completed escort is immediately reusable at the miner's home and keeps its original berth across reload and another cancelled meeting", () => {
  const f = fixture(); f.claim(); f.until(() => f.state.flights.escort.lowsecExpedition?.status === "complete");
  assert.equal(f.state.flights.escort.currentSystemID, 1);
  assert.equal(meeting.standby(f.state.flights.escort), true);
  f.reload(); const escort = f.state.flights.escort;
  assert.equal(meeting.standby(escort), true); assert.equal(escort.missionJourney.home.systemID, 6);
  assert.equal(permission.owned(escort), null, "standby cannot keep the old trip's routing authority");
  assert.equal(permission.permits(escort, [1], {}), true);
  assert.equal(permission.permits(escort, [1, 2], {}), false, "standby grants no travelling exception to another task");
  f.state.flights.miner.missionID = "other-work"; f.add("next-miner", "miner", 4);
  assert.equal(f.claim(60001, { missionID: "second", systemID: 5 }).success, true);
  assert.equal(f.state.flights["next-miner"].lowsecExpedition.escortFlightID, "escort");
  assert.equal(escort.missionJourney.ownerID, "second"); assert.equal(escort.missionJourney.home.systemID, 6);
  assert.equal(escort.lowsecExpedition.rendezvousHandoffOwnerID, undefined);
  assert.deepEqual(escort.lowsecExpedition.rendezvousSystemIDs, [1, 2, 3, 4]);
  assert.equal(f.operations.release("next-miner", "second", 60002), true);
  f.until(() => escort.lowsecExpedition.status === "complete");
  assert.equal(escort.currentSystemID, 6); assert.equal(custody.unreserved(escort), true);
});

test("a combat-pinned standby escort is unavailable and another free supplied wing wins", () => {
  const f = fixture(); f.claim(); f.until(() => f.state.flights.escort.lowsecExpedition?.status === "complete");
  const escort = f.state.flights.escort; escort.materialized = true; escort.pinned = true;
  f.d.meetingPinned = flight => flight.pinned === true;
  f.add("free", "escort", 7);
  assert.equal(f.claim(60001, { missionID: "second" }).success, true);
  assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "free");
  assert.equal(meeting.standby(escort), true); assert.equal(escort.missionJourney.ownerID, "request");
});

test("a saved standby handoff resumes the transfer or restores the free escort and releases its waiting miner", async t => {
  for (const interrupted of [false, true]) {
    const f = fixture(); f.claim(); f.until(() => f.state.flights.escort.lowsecExpedition?.status === "complete");
    f.state.flights.miner.missionID = "other-work"; f.add("next-miner", "miner", 4);
    const handoff = f.journeys.handoff; let captured;
    t.mock.method(f.journeys, "handoff", (...args) => {
      if (args[2].ownerID === "second" && !captured) captured = structuredClone(f.state);
      return handoff(...args);
    });
    assert.equal(f.claim(60001, { missionID: "second", systemID: 5 }).success, true);
    assert.equal(captured.flights.escort.missionJourney.ownerID, "request");
    assert.equal(captured.flights.escort.lowsecExpedition.rendezvousHandoffOwnerID, "request");
    const storage = require("../src/space/npc/ambientTraffic/livingUniverseState");
    assert.equal(storage.writeState({ ...captured, updatedAtMs: Date.now() }).success, true);
    assert.equal((await require("./helpers/finishPending").finishPending(() => storage.flushDurably(),
      result => result.success === true)).success, true); f.reload(storage.readState());
    if (interrupted) t.mock.method(f.journeys, "handoff", () => ({ success: false, errorMsg: "JOURNEY_HANDOFF_NOT_READY" }));
    f.tick(60002);
    if (interrupted) {
      assert.equal(f.state.flights["next-miner"].lowsecExpedition.status, "cancelled");
      assert.equal(custody.unreserved(f.state.flights["next-miner"]), true);
      assert.equal(meeting.standby(f.state.flights.escort), true);
      assert.equal(f.state.flights.escort.lowsecExpedition.ownerID, "request");
      assert.equal(f.state.flights.escort.missionJourney.home.systemID, 6);
    } else {
      assert.equal(f.state.flights.escort.missionJourney.ownerID, "second");
      assert.equal(f.state.flights.escort.lowsecExpedition.rendezvousHandoffOwnerID, undefined);
      f.until(() => f.state.flights["next-miner"].lowsecExpedition.status === "outbound");
    }
    t.mock.restoreAll();
  }
});

test("withdrawing a stale pairing never sends an escort on another request home", () => {
  const f = fixture(); f.claim(); const escort = f.state.flights.escort;
  escort.lowsecExpedition.ownerID = "another-request";
  const before = structuredClone(escort.missionJourney);
  assert.equal(f.operations.release("miner", "request", 2), true);
  assert.deepEqual(escort.missionJourney, before); assert.equal(escort.lowsecExpedition.status, "rendezvous");
  assert.equal(custody.unreserved(f.state.flights.miner), true);
});

test("only the current empire escort can start recovery for a live trip, including cleared completed requests", () => {
  const escort = { flightID: "escort", lowsecExpedition: { empireRequest: true, ownerID: "request" } };
  const miner = { family: "miner", lowsecExpedition: { empireRequest: true, ownerID: "request", escortFlightID: "escort", status: "mining" } };
  assert.equal(meeting.recoverLinkedVIP(escort, miner), true);
  for (const status of ["rendezvous", "forming", "complete", "cancelled", "lost"]) {
    miner.lowsecExpedition.status = status;
    assert.equal(meeting.recoverLinkedVIP(escort, miner), false, status);
  }
  miner.lowsecExpedition.status = "mining"; miner.lowsecExpedition.ownerID = "other-request";
  assert.equal(meeting.recoverLinkedVIP(escort, miner), false);
  delete miner.lowsecExpedition;
  assert.equal(meeting.recoverLinkedVIP(escort, miner), false, "clearing a finished request cannot restore its old escort link");
  assert.equal(meeting.recoverLinkedVIP({ lowsecExpedition: { pirate: true } }, miner), true,
    "legacy pirate and local escort recovery retain their existing rule");
});

test("escort loss after the trip starts keeps today's rule: return the miner, without replacement", () => {
  const f = fixture(); f.claim(); f.until(() => f.state.flights.miner.lowsecExpedition.status === "outbound");
  f.add("reserve", "escort", 4); delete f.state.flights.escort; f.tick();
  assert.equal(f.state.flights.miner.lowsecExpedition.returnReason, "escort-lost");
  assert.equal(f.state.flights.reserve.missionJourney, undefined);
});

test("a remote escort continues defense while a returning miner is pinned, then covers its home journey", () => {
  const f = fixture(); f.claim(); f.until(() => f.state.flights.miner.lowsecExpedition.status === "mining");
  const miner = f.state.flights.miner, escort = f.state.flights.escort;
  let mayDepart = false, defended = 0;
  f.d.escortMayDepart = () => mayDepart;
  f.d.defend = (m, e) => { assert.equal(m, miner); assert.equal(e, escort); defended++; };
  f.operations.release("miner", "request", 30001); f.operations.tick(31001);
  assert.equal(escort.missionJourney.pending, undefined); assert.ok(defended > 0);
  mayDepart = true; f.operations.tick(32001);
  assert.equal(escort.missionJourney.pending.destination.systemID, 1);
  assert.equal(escort.lowsecExpedition.escortHomebound, false);
  f.until(() => miner.phase === "docked");
  f.until(() => escort.lowsecExpedition.status === "complete"); assert.equal(escort.currentSystemID, 1);
  assert.equal(meeting.standby(escort), true);
});

function fallbackFixture() {
  const f = fixture(); f.d.workDurationMs = () => 10 * 60 * 60_000;
  f.claim(); f.until(() => f.state.flights.miner.lowsecExpedition.status === "mining");
  const miner = () => f.state.flights.miner, escort = () => f.state.flights.escort;
  for (const actor of Object.values(f.state.actors)) actor.stockDrawn = true;
  miner().actorIDs.push("support");
  f.state.actors.support = { actorID: "support", flightID: "miner", role: "mining_support", stockDrawn: false,
    capsuleerRecovery: { phase: "home" } };
  miner().requiredCrew = { miner: 1, mining_support: 1, escort: 1 };
  miner().missionJourney.casualties = ["support"];
  const stored = {}, errors = [];
  const actors = flight => flight.actorIDs.map(id => f.state.actors[id]);
  const groups = require("../src/space/npc/ambientTraffic/livingCapsuleerGroups").createLivingCapsuleerGroups({
    state: () => f.state, storage: {
      list: kind => stored[kind] || {},
      put(kind, id, row) { (stored[kind] ||= {})[id] = structuredClone(row); return structuredClone(row); },
    }, journeys: f.journeys, runtime: () => ({}), actors,
    crew(flight) {
      const crew = actors(flight);
      if (flight === miner() && escort().currentSystemID === flight.currentSystemID)
        crew.push(...actors(escort()));
      return crew;
    },
    world: { getStationByID: id => ({ stationID: id, solarSystemID: id / 100 }),
      getStationsForSystem: id => [{ stationID: id * 100 }],
      getStargatesForSystem: id => (f.graph.get(id) || []).map(destinationSolarSystemID => ({ destinationSolarSystemID })) },
    pilotHome: () => ({ stationID: 100, systemID: 1 }), employerBases: () => new Set([200]),
    dockAllowed: () => true, freightOrigin: () => 100, route: () => ({ systemIDs: [1] }),
    cleanup(flight) { flight.materialized = false; }, mark() {}, sync() {}, checkpoint: () => true,
    cancelTask: () => true, finishTask(flight) { flight.lowsecExpedition.status = "cancelled"; return true; },
    error: error => errors.push(error.message),
  });
  let now = 200001, defended = 0;
  f.d.defend = () => { defended++; };
  f.reload(); // Recreate the factory with its explicit defense dependency.
  assert.equal(groups.casualty(miner(), { lossID: "support-combat-loss" }, now).phase, "fallback");
  return { f, miner, escort, groups, errors, get defended() { return defended; }, get now() { return now; },
    advance(target) { now = target; },
    until(predicate, limit = 100) {
      for (let i = 0; !predicate() && i < limit; i++) { groups.tick(now); f.tick(now); now += 1000; }
      assert.deepEqual(errors, []); assert.ok(predicate());
    },
  };
}

test("native combat fallback keeps the escort with its miner, including reload and resuming the original trip", () => {
  const r = fallbackFixture();
  r.until(() => r.groups.get(r.miner()).phase === "waiting" && r.escort().missionJourney.status === "arrived" &&
    !r.escort().missionJourney.pending && r.escort().currentSystemID === 2);
  assert.equal(r.miner().currentSystemID, 2); assert.equal(r.miner().phase, "docked");
  assert.equal(r.escort().missionJourney.destination.anchorID, 200);
  assert.equal(r.escort().missionJourney.home.systemID, 6); assert.ok(r.defended > 0);
  assert.equal(r.escort().lowsecExpedition.followingRecovery, true);
  r.f.reload(); assert.equal(r.escort().lowsecExpedition.followingRecovery, true);
  delete r.f.state.actors.support.capsuleerRecovery; r.f.state.actors.support.stockDrawn = true;
  r.groups.wake(r.miner(), r.now);
  r.until(() => !r.miner().capsuleerGroupRecovery && !r.escort().lowsecExpedition.followingRecovery &&
    r.miner().missionJourney.status === "arrived" && r.escort().missionJourney.status === "arrived");
  assert.equal(r.groups.get(r.miner()).outcome, "reinforced");
  assert.equal(r.miner().currentSystemID, 3); assert.equal(r.escort().currentSystemID, 3);
  assert.equal(r.escort().missionJourney.destination.anchorID, 350);
  r.f.operations.release("miner", "request", r.now);
  r.until(() => r.escort().lowsecExpedition.status === "complete");
  assert.equal(r.miner().currentSystemID, 1); assert.equal(r.escort().currentSystemID, 1);
  assert.equal(meeting.standby(r.escort()), true);
});

test("native one-hour combat fallback cancellation keeps the escort on the miner's return home", () => {
  const r = fallbackFixture();
  r.until(() => r.groups.get(r.miner()).phase === "waiting" && r.escort().missionJourney.status === "arrived" &&
    !r.escort().missionJourney.pending && r.escort().currentSystemID === 2);
  r.advance(r.groups.get(r.miner()).cancelAtMs + 1);
  r.until(() => r.miner().missionJourney?.destination.systemID === 1);
  assert.equal(r.escort().missionJourney.pending?.destination.systemID || r.escort().missionJourney.destination.systemID, 1);
  assert.equal(r.escort().lowsecExpedition.escortHomebound, undefined);
  r.until(() => r.groups.get(r.miner()).phase === "complete");
  assert.equal(r.groups.get(r.miner()).outcome, "cancelled"); assert.equal(r.miner().currentSystemID, 1);
  r.until(() => r.escort().lowsecExpedition.status === "complete");
  assert.equal(r.escort().currentSystemID, 1); assert.equal(meeting.standby(r.escort()), true);
});

test("nearest search shares a fixed pass budget, continues beyond 32 jumps, and does no routes per escort", () => {
  const f = fixture(2000); delete f.state.flights.escort; f.add("remote", "escort", 1500);
  for (let i = 1501; i <= 2000; i++) f.add(`escort-${i}`, "escort", i);
  for (let i = 0; i < 11000; i++) f.state.flights[`unrelated-${i}`] = { family: "hauler" };
  let plans = 0, attempts = 2;
  const plan = f.d.plan;
  f.d.plan = (...args) => { plans++; assert.equal(args[2], 1, "only the miner's work route is planned"); return plan(...args); };
  assert.equal(f.claim().errorMsg, "ESCORT_ROUTE_SEARCH_PENDING");
  assert.equal(f.work, meeting.SEARCH_WORK_PER_PASS); assert.equal(custody.unreserved(f.state.flights.miner), true);
  assert.equal(f.claim().errorMsg, "ESCORT_ROUTE_SEARCH_PENDING"); assert.equal(f.work, meeting.SEARCH_WORK_PER_PASS);
  let result;
  for (let now = 2; now < 20; now++) {
    attempts++;
    const before = f.work; result = f.claim(now); assert.ok(f.work - before <= meeting.SEARCH_WORK_PER_PASS);
    if (result.success) break;
  }
  assert.equal(result.success, true); assert.equal(plans, attempts, "501 escorts do not get 501 route calculations per claim");
  assert.equal(f.state.flights.remote.lowsecExpedition.rendezvousSystemIDs.length, 1500);
  assert.equal(f.state.flights.miner.phase, "docked");
});

test("a reloaded interrupted pairing or expired meeting releases the waiting miner with a reason", () => {
  const f = fixture(); f.claim(); delete f.state.flights.escort.missionJourney; f.reload(); f.tick();
  assert.equal(f.state.flights.miner.lowsecExpedition.status, "cancelled");
  assert.equal(f.state.flights.miner.lowsecExpedition.returnReason, "MEETING_ESCORT_JOURNEY_UNAVAILABLE");
  assert.equal(custody.unreserved(f.state.flights.miner), true);
  f.until(() => f.state.flights.escort.lowsecExpedition.status === "complete");
  assert.equal(custody.unreserved(f.state.flights.escort), true); assert.equal(f.state.flights.escort.currentSystemID, 6);
  const expired = fixture(); expired.claim(); expired.reload(); expired.operations.tick(3 * 60 * 60_000 + 2);
  assert.equal(expired.state.flights.miner.lowsecExpedition.status, "cancelled");
  assert.equal(custody.unreserved(expired.state.flights.miner), true);
});

test("cached distance searches observe a nearer escort becoming supplied or free on the next claim", () => {
  const f = fixture(); f.add("near", "escort", 2).unfit = true;
  assert.equal(f.claim().success, true); assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "escort");
  f.operations.release("miner", "request", 2); f.state.flights.near.unfit = false;
  assert.equal(f.claim(3, { missionID: "next" }).success, true);
  assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "near");
});


test("forming retains the escort's entire meeting road until its last gate arrival settles", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  f.until(() => f.state.flights.miner.lowsecExpedition.status === "forming");
  const escort = f.state.flights.escort;
  assert.equal(escort.missionJourney.stage, "transit");
  const recorded = escort.missionJourney.systemIDs;
  assert.deepEqual(permission.route(escort, recorded[0], recorded.at(-1)), recorded,
    "the scheduled territory gate must still admit the incoming escort while its miner forms");
  f.until(() => f.state.flights.miner.lowsecExpedition.status === "outbound");
  assert.equal(f.state.flights.miner.lowsecExpedition.tripStartedAtMs > 0, true);
});


test("a stale returning expedition cannot keep ordering an escort already owned by a later traffic journey", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  f.until(() => f.state.flights.escort.lowsecExpedition.status === "complete");
  const escort = f.state.flights.escort, old = escort.lowsecExpedition;
  old.status = "returning"; // The revived historical row in the played evidence.
  escort.missionJourney = { ...escort.missionJourney, ownerID: "current-traffic", kind: "traffic_escort" };
  const journey = structuredClone(escort.missionJourney);
  f.operations.tick(70001);
  assert.equal(old.status, "cancelled");
  assert.equal(old.returnReason, "EXPEDITION_JOURNEY_REASSIGNED");
  assert.deepEqual(escort.missionJourney, journey);
  assert.equal(escort.currentSystemID, 1);
  f.operations.tick(71001);
  assert.deepEqual(escort.missionJourney, journey, "the old collector cannot cancel the new escort assignment");
});
