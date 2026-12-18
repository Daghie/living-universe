"use strict";

// LANE A foundation rows (item 87): the frozen corp flight interface lanes B/C/D
// code against, with BUILD CONDITIONS BC1/BC3/BC4/BC6. RED on c5c8a9344: the
// modules do not exist (MODULE_NOT_FOUND).
//
// Rows:
//  - interface keys + role registry;
//  - F6 one re-read+merge sim-row writer (a concurrent `killed` survives);
//  - scheduler arms on the earliest due flight and tickOnce ticks+saves it;
//  - divert goes through the CORP map with the caller's journey owner (BC3: the op
//    claim is separate, on flight.opID; a second op is refused; the pointer survives
//    a save);
//  - BC1: corp hulls never call npcPhysicalBudget; the own counter counts per system
//    and logs over the review limit once (never a refusal);
//  - BC4: a wing is one flight with members[]; the lead's row stores it, each member
//    row gets the wing pointer; per-member tripKey/killed; a member resolves its wing;
//  - BC6: getState().actors carries the C2 actor + fitted ship fields (no fallback hull);
//  - F1/C2: adopt clears any LU stamp; recordLosses books 73c only.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { corpActorShape, createCorpHulls } = require("../src/space/npc/ambientTraffic/corp/corpHulls");

const MEMBER = { characterID: 140000005, corporationID: 98000001, allianceID: 0,
  homeSystemID: 30000142, homeStationID: 60003760, careerRole: "miner", hullTypeID: 17480 };

function fixture(membersById = { [MEMBER.characterID]: MEMBER }, patch = {}) {
  const rows = new Map();
  // Production has a simulation row for every member; seed one so the writer has a row to merge.
  for (const id of Object.keys(membersById)) rows.set(Number(id), { characterID: Number(id), flight: null });
  let tickAt = 0;
  const calls = { fitted: 0 };
  // F10 row: the ordered trace of row writes vs the journey's native tick.
  const order = [];
  const journeys = {
    diverted: [],
    assign(flightID, request, at) { this.assigned = { flightID, request, at }; return { success: true }; },
    divert(flightID, ownerID, destination, at) { this.diverted.push({ flightID, ownerID, destination, at }); return { success: true }; },
    returnHome() { return { success: true }; },
    tick(runtime, mover, at) { order.push({ kind: "tick" }); tickAt = at; mover.phase = "virtual_transit"; mover.nextTransitionAtMs = at + 5000; return true; },
  };
  const flights = createCorpFlights({
    ownerPorts: {},
    createTravel: () => ({ journeys }),
    getMember: id => membersById[Number(id)] || null,
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { order.push({ kind: "save", row: JSON.parse(JSON.stringify(row)) }); rows.set(Number(row.characterID), row); return { success: true }; },
    makeMover: (member, row) => {
      const flight = (row && row.flight) || {};
      const members = Array.isArray(flight.members) && flight.members.length
        ? flight.members.map(entry => ({ ...entry }))
        : [{ characterID: member.characterID, tripKey: "", killed: null }];
      return {
        flightID: members.length > 1 ? `corp_wing:${member.characterID}` : `corp:${member.characterID}`,
        characterID: member.characterID, leadCharacterID: member.characterID, corpID: member.corporationID,
        members, actorIDs: members.map(entry => entry.characterID),
        family: "corp_work", phase: "docked", materialized: false, entityIDs: [],
        currentSystemID: member.homeSystemID, homeSystemID: member.homeSystemID, homeStationID: member.homeStationID,
        role: "miner", nextTransitionAtMs: Number(flight.nextTransitionAtMs) || 0, opID: flight.opID || null,
      };
    },
    identity: {
      actorOf: flight => corpActorShape(membersById[flight.characterID] || MEMBER),
      fittedShipOf: member => { calls.fitted += 1;
        return { shipTypeID: member.hullTypeID, modules: [{ typeID: 3170 }], skills: { Gunnery: 5 } }; },
    },
    now: () => 1765000000000,
    ...patch,
  });
  return { flights, rows, journeys, calls, order, tickAt: () => tickAt };
}

test("frozen interface: keys exist and a role registers", () => {
  const { flights } = fixture();
  for (const key of ["registerRole", "ensure", "get", "list", "formWing", "dissolveWing", "setMember",
    "claimOp", "clearOp", "assign", "divert", "returnHome", "tickOnce", "saveFlight", "getState",
    "start", "stop", "status"]) {
    assert.equal(typeof flights[key], "function", `interface key ${key}`);
  }
  flights.registerRole("miner", { onTick() {} });
  assert.deepEqual(flights.roles(), ["miner"]);
  assert.equal(flights.get(MEMBER.characterID), null);
});

test("F6: the one writer re-reads the row; a concurrent killed field survives", () => {
  const { flights, rows } = fixture();
  rows.set(MEMBER.characterID, { characterID: MEMBER.characterID, serial: 3, killed: null, flight: null });
  const mover = flights.ensure(MEMBER, 1000);
  mover.nextTransitionAtMs = 2000;
  rows.get(MEMBER.characterID).killed = { tripKey: "pcs:140000005:3", atMs: 1500 };
  assert.equal(flights.saveFlight(MEMBER.characterID).success, true);
  assert.deepEqual(rows.get(MEMBER.characterID).killed, { tripKey: "pcs:140000005:3", atMs: 1500 });
  assert.equal(rows.get(MEMBER.characterID).flight.role, "miner");
  assert.equal(rows.get(MEMBER.characterID).serial, 3, "other row fields untouched");
});

test("scheduler arms on the earliest due flight and tickOnce ticks+saves it", () => {
  const { flights, rows, tickAt } = fixture();
  rows.set(MEMBER.characterID, { characterID: MEMBER.characterID, flight: { nextTransitionAtMs: 2000 } });
  flights.ensure(MEMBER);
  assert.equal(flights.status().armed, true);
  const fired = flights.tickOnce(2000);
  assert.equal(fired.due, 1);
  assert.equal(fired.ticked, 1);
  assert.equal(fired.saved, 1);
  assert.equal(tickAt(), 2000);
  assert.equal(rows.get(MEMBER.characterID).flight.phase, "virtual_transit");
  flights.stop();
});

test("BC3: divert uses the corp map and the caller's journey owner; the op claim is separate", () => {
  const { flights, journeys } = fixture();
  flights.ensure(MEMBER);
  assert.equal(flights.divert(MEMBER.characterID, "corp_work:140000005",
    { systemID: 30000142, anchorID: 60003760 }, 2000).success, true);
  assert.deepEqual(journeys.diverted[0], { flightID: "corp:140000005",
    ownerID: "corp_work:140000005", destination: { systemID: 30000142, anchorID: 60003760 }, at: 2000 });
  assert.equal(flights.claimOp(MEMBER.characterID, 77).success, true);
  assert.equal(flights.get(MEMBER.characterID).opID, 77);
  assert.equal(flights.claimOp(MEMBER.characterID, 78).errorMsg, "CORP_FLIGHT_IN_OTHER_OP");
  flights.clearOp(MEMBER.characterID);
  assert.equal(flights.get(MEMBER.characterID).opID, null);
});

test("BC1: no npcPhysicalBudget, own per-system counter, one over-limit log, never a refusal", () => {
  const logs = [];
  const hulls = createCorpHulls({ log: { warn: line => logs.push(line) }, now: () => 1765000000000, limitPerSystem: 2 });
  const flight = { flightID: "corp:1", characterID: 1, currentSystemID: 30000142, actorIDs: [1, 2, 3] };
  // RV-87 finding 2: the REAL hull state asks canMaterialize(flight, options) and
  // refuses on a falsy answer - the port answers a plain true (no cap, owner Q3).
  assert.equal(hulls.canMaterialize(flight, {}), true);
  hulls.note(flight);
  assert.deepEqual(hulls.counts(), { bySystem: { 30000142: 3 }, total: 3 });
  // RV-87 finding 8: a due tick on a still-materialized flight must NOT add the
  // hull set again - one contribution per materialization.
  hulls.note(flight);
  assert.deepEqual(hulls.counts(), { bySystem: { 30000142: 3 }, total: 3 }, "the second note is a no-op");
  assert.equal(logs.length, 1, "rate-limited over-limit line");
  assert.match(logs[0], /own counter, no cap/);
  hulls.release(flight);
  assert.deepEqual(hulls.counts(), { bySystem: {}, total: 0 }, "release removes exactly this flight's 3");
});

test("BC4: a wing is one flight; lead row stores it, member rows get the pointer, per-member state", () => {
  const other = { ...MEMBER, characterID: 140000006 };
  const { flights, rows } = fixture({ [MEMBER.characterID]: MEMBER, [other.characterID]: other });
  rows.set(MEMBER.characterID, { characterID: MEMBER.characterID, flight: null });
  rows.set(other.characterID, { characterID: other.characterID, flight: null });
  flights.ensure(MEMBER);
  flights.ensure(other);
  assert.equal(flights.formWing(MEMBER.characterID, [other.characterID]).success, true);
  const wing = flights.get(MEMBER.characterID);
  assert.deepEqual(wing.actorIDs, [MEMBER.characterID, other.characterID]);
  assert.equal(wing.flightID, `corp_wing:${MEMBER.characterID}`);
  const lead = rows.get(MEMBER.characterID).flight;
  assert.equal(lead.wing, true);
  assert.equal(lead.members.length, 2);
  assert.deepEqual(rows.get(other.characterID).flight, { flightID: `corp_wing:${MEMBER.characterID}`,
    wingLeadID: MEMBER.characterID, role: "miner" });
  assert.equal(flights.setMember(MEMBER.characterID, other.characterID,
    { tripKey: "pcs:140000006:4", killed: { tripKey: "pcs:140000006:4" } }).success, true);
  assert.deepEqual(rows.get(MEMBER.characterID).flight.members[1],
    { characterID: other.characterID, tripKey: "pcs:140000006:4", killed: { tripKey: "pcs:140000006:4" } });
  // A member resolves its wing through the pointer on its own row.
  flights._testing.byMember.clear();
  flights._testing.flights.clear();
  const reloaded = flights.ensure(other);
  assert.equal(reloaded.flightID, `corp_wing:${MEMBER.characterID}`);
  assert.deepEqual(reloaded.actorIDs, [MEMBER.characterID, other.characterID]);
  flights.dissolveWing(MEMBER.characterID);
  assert.equal(flights.get(MEMBER.characterID).flightID, `corp:${MEMBER.characterID}`);
});

test("BC6: getState().actors carries the C2 actor + fitted ship fields", () => {
  const { flights } = fixture();
  flights.ensure(MEMBER);
  const state = flights.getState();
  const actor = state.actors[MEMBER.characterID];
  assert.equal(actor.actorID, MEMBER.characterID);
  assert.equal(actor.factionID, 0);
  assert.equal(actor.corporationID, MEMBER.corporationID);
  assert.equal(actor.shipTypeID, MEMBER.hullTypeID, "fitted ship, not the fallback hull");
  assert.deepEqual(actor.modules, [{ typeID: 3170 }]);
  assert.deepEqual(actor.pilot, { characterID: MEMBER.characterID, allianceID: 0 });
});

test("BC6/RV-87-6: the ETA state is built once per tick, not once per estimate call", () => {
  const { flights, rows, calls } = fixture();
  rows.set(MEMBER.characterID, { characterID: MEMBER.characterID, flight: { nextTransitionAtMs: 2000 } });
  flights.ensure(MEMBER);
  const state = flights.getState();
  assert.equal(calls.fitted, 1, "one fitted-shape build for the state");
  assert.equal(flights.getState(), state, "the same state object between calls");
  for (let index = 0; index < 50; index += 1) {
    assert.equal(flights.getState().actors[MEMBER.characterID].shipTypeID, MEMBER.hullTypeID);
  }
  assert.equal(calls.fitted, 1, "50 ETA reads inside one tick cost ONE build (no O(N) per call)");
  assert.equal(flights.tickOnce(2000).ticked, 1);
  flights.getState();
  assert.equal(calls.fitted, 2, "each new tick rebuilds once, so member data stays fresh");
  flights.stop();
});

test("F1/C2: adopt takes the REAL spawn-result shape; sets entityIDs/materialized; no LU stamp", () => {
  const removed = [];
  const hulls = createCorpHulls({ cleanupEntity: entityID => removed.push(entityID) });
  const actor = corpActorShape(MEMBER);
  const flight = { flightID: `corp:${MEMBER.characterID}`, corpID: MEMBER.corporationID,
    characterID: MEMBER.characterID, actorIDs: [MEMBER.characterID], role: "miner",
    currentSystemID: MEMBER.homeSystemID, materialized: false, entityIDs: [] };
  const entity = { itemID: 501, ownerID: 1, livingUniverseFlightID: "lu-1", livingUniverseActorID: 7,
    capsuleerIssueToken: "tok", warFactionIDOverride: 500001 };
  // livingMissionHullState.js:135: adopt(scene, flight, { data: { spawned } }, { actors }).
  assert.equal(hulls.adopt({}, flight, { data: { spawned: [{ entity }] } }, { actors: [actor] }), true);
  assert.deepEqual(flight.entityIDs, [501]);
  assert.equal(flight.leadEntityID, 501);
  assert.equal(flight.materialized, true, "the mover is materialized (the journey's spawn guard)");
  for (const key of ["livingUniverseFlightID", "livingUniverseActorID", "capsuleerIssueToken"]) {
    assert.equal(key in entity, false, `${key} cleared`);
  }
  assert.equal(entity.ownerID, MEMBER.characterID);
  assert.equal(entity.warFactionIDOverride, 0, "no faction on a corp hull");
  assert.equal(entity.npcPilotCharacterID, MEMBER.characterID);
  assert.equal(hulls.counts().total, 1, "adopt notes the counter on the false->true transition");
  // A second adopt of the same materialized mover is refused: never two hull sets.
  assert.equal(hulls.adopt({}, flight, { data: { spawned: [{ entity: { itemID: 502 } }] } }, { actors: [actor] }), false);
  assert.deepEqual(flight.entityIDs, [501]);
  assert.equal(hulls.counts().total, 1, "the refused adopt counts nothing");
  // livingMissionJourney.js:319: cleanup(flight) - ONE argument - removes and releases.
  assert.equal(hulls.cleanup(flight), true);
  assert.deepEqual(removed, [501], "the entity is destroyed through cleanupEntity(itemID)");
  assert.equal(flight.materialized, false);
  assert.deepEqual(flight.entityIDs, []);
  assert.equal(hulls.counts().total, 0);
  // livingMissionHullState.js:114: cleanupEntity(itemID) - ONE argument, no flight.
  hulls.cleanupEntity(777);
  assert.deepEqual(removed, [501, 777]);
  // Loss fix (87 perf round): recordLosses runs on EVERY journey tick of a drawn flight, so it reports only a
  // hull that is really gone (not live, not stored), once. It used to report every actor on every call.
  const booked = [];
  const live = new Set([501, 502]);
  const stored = new Set();
  const ledger = createCorpHulls({
    onHullLost: (flight, actorID) => booked.push(actorID),
    getLiveEntities: (_runtime, flight) => (flight.entityIDs || []).filter(id => live.has(id)).map(itemID => ({ itemID })),
    getStoredHull: id => (stored.has(id) ? { itemID: id } : null),
  });
  const drawn = { flightID: "corp:11", actorIDs: [11, 12], entityIDs: [501, 502], entityActorIDs: [11, 12] };
  ledger.recordLosses(null, drawn, 1000);
  assert.deepEqual(booked, [], "both hulls are live: nothing is lost");
  live.delete(502);
  stored.add(502);
  ledger.recordLosses(null, drawn, 2000);
  assert.deepEqual(booked, [], "a stored (surviving) hull is not a kill");
  stored.delete(502);
  ledger.recordLosses(null, drawn, 3000);
  ledger.recordLosses(null, drawn, 4000);
  assert.deepEqual(booked, [12], "the hull gone from the scene is reported once, for ITS actor");
  const blind = [];
  createCorpHulls({ onHullLost: (flight, actorID) => blind.push(actorID) }).recordLosses(null, drawn, 5000);
  assert.deepEqual(blind, [], "no live-entity port: nothing can be proven lost, nothing is reported");
  // X1 (final re-check): a wing's dissolveWing/carry changes the flightID while the dead hull stays in entityIDs:
  // the same dead hull must not be reported again under the new flightID.
  const renamed = [];
  const once = createCorpHulls({ onHullLost: (flight, actorID) => renamed.push(actorID),
    getLiveEntities: () => [], getStoredHull: () => null });
  once.recordLosses(null, { flightID: "corp_wing:11", actorIDs: [11], entityIDs: [601], entityActorIDs: [11] }, 1000);
  once.recordLosses(null, { flightID: "corp:11", actorIDs: [11], entityIDs: [601], entityActorIDs: [11] }, 2000);
  assert.deepEqual(renamed, [11], "the same dead entity under a new flightID is reported once");
});

test("X2: a drawn hull whose system scene is gone (empty-scene disposal, no death) is not reported lost", () => {
  const booked = [];
  const hulls = createCorpHulls({ onHullLost: (flight, actorID) => booked.push(actorID),
    getLiveEntities: (runtime, flight) => {   // the LU port: no scene -> []
      const scene = runtime && runtime.scenes instanceof Map ? runtime.scenes.get(flight.currentSystemID) || null : null;
      return scene ? (flight.entityIDs || []).map(id => scene.getEntityByID(id)).filter(Boolean) : [];
    },
    getStoredHull: () => null });
  const flight = { flightID: "corp:140000001", actorIDs: [140000001], entityIDs: [900001], entityActorIDs: [140000001], currentSystemID: 30000142 };
  const scene = { getEntityByID: id => (id === 900001 ? { itemID: 900001 } : null) };
  hulls.recordLosses({ scenes: new Map([[30000142, scene]]) }, flight, 1000);
  assert.deepEqual(booked, [], "scene present, hull live: nothing");
  hulls.recordLosses({ scenes: new Map() }, flight, 2000);
  assert.deepEqual(booked, [], "scene disposed (hull dematerialized, not killed): nothing is reported");
  const killedScene = { getEntityByID: () => null };   // scene alive, hull gone = a real loss
  hulls.recordLosses({ scenes: new Map([[30000142, killedScene]]) }, flight, 3000);
  assert.deepEqual(booked, [140000001], "scene present and the hull gone: reported once");
});

// X1 (final re-check of 87 perf): the real flights engine + the journey tick calling the merged recordLosses on
// every pass (livingMissionJourney.js:452); the wing transition is done as playerCorpWings.transition does it.
function wingLossScenario(count, killIndex, onLost) {
  const clock = { now: 1765000000000 };
  const members = {}; const rows = new Map();
  const mk = i => ({ characterID: 140000000 + i, corporationID: 98000001, allianceID: 0,
    homeSystemID: 30000142, homeStationID: 60003760, careerRole: "miner", hullTypeID: 17480 });
  for (let i = 1; i <= count; i += 1) { members[mk(i).characterID] = mk(i); rows.set(mk(i).characterID, { characterID: mk(i).characterID, flight: null }); }
  const live = new Set();
  const reports = [];
  let merged = null;
  let flights = null;
  const journeys = {
    assign() { return { success: true }; }, divert() { return { success: true }; }, returnHome() { return { success: true }; },
    tick(runtime, mover, at) { if (mover.materialized) merged.recordLosses(runtime, mover, at); mover.nextTransitionAtMs = at + 1000; return true; },
  };
  flights = createCorpFlights({
    ownerPorts: {},
    createTravel: ports => { merged = ports; return { journeys }; },
    getMember: id => members[Number(id)] || null,
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { rows.set(Number(row.characterID), JSON.parse(JSON.stringify(row))); return { success: true }; },
    identity: { actorOf: m => corpActorShape(m), fittedShipOf: m => ({ shipTypeID: m.hullTypeID, modules: [], skills: {} }) },
    getLiveEntities: (_rt, flight) => (flight.entityIDs || []).filter(id => live.has(id)).map(itemID => ({ itemID })),
    getStoredHull: () => null,
    onHullLost: (flight, actorID, at) => { reports.push({ flightID: flight.flightID, actorID }); onLost(flights, actorID, at); },
    now: () => clock.now,
  });
  const ids = [];
  for (let i = 1; i <= count; i += 1) { flights.ensure(mk(i), clock.now); ids.push(mk(i).characterID); }
  flights.formWing(ids[0], ids.slice(1), clock.now);
  const wing = flights.get(ids[0]);
  wing.missionJourney = { ownerID: `corp_work:${ids[0]}`, status: "outbound", stage: "travel" };
  wing.phase = "warping_to_duty";
  wing.materialized = true;
  wing.entityIDs = ids.map((_, k) => 900001 + k);
  wing.entityActorIDs = ids.slice();
  wing.leadEntityID = wing.entityIDs[0];
  for (const e of wing.entityIDs) live.add(e);
  live.delete(wing.entityIDs[killIndex]);
  for (let pass = 0; pass < 5; pass += 1) {
    for (const m of flights.list()) if (m.missionJourney && !(m.nextTransitionAtMs > 0 && m.nextTransitionAtMs <= clock.now)) m.nextTransitionAtMs = clock.now;
    flights._testing.scheduler._testing.fire(clock.now);
    clock.now += 1000;
  }
  return reports.filter(r => r.actorID === ids[killIndex]);
}

test("X1: a wing member's dead hull carried across dissolveWing is reported exactly once", () => {
  const reports = wingLossScenario(2, 1, flights => {
    const lead = 140000001;
    if (flights.get(lead) && flights.get(lead).flightID.startsWith("corp_wing:")) flights.dissolveWing(lead);
  });
  assert.equal(reports.length, 1, `2-wing, member lost: ${JSON.stringify(reports)}`);
});

test("X1: a lost wing LEAD (dissolveWing + carryFlight + formWing) reports the dead hull exactly once", () => {
  const reports = wingLossScenario(3, 0, flights => {
    const mover = flights.get(140000001);
    if (!mover || !mover.flightID.startsWith("corp_wing:")) return;
    flights.dissolveWing(140000001);
    flights.carryFlight(140000001, 140000002, [140000002, 140000003]);
    flights.formWing(140000002, [140000003]);
  });
  assert.equal(reports.length, 1, `3-wing, lead lost: ${JSON.stringify(reports)}`);
});

test("F10 (finding 5): tickOnce checkpoints the mover row BEFORE the journey's native side effects", () => {
  const { flights, rows, order } = fixture();
  rows.set(MEMBER.characterID, { characterID: MEMBER.characterID, serial: 3, flight: { nextTransitionAtMs: 2000 } });
  flights.ensure(MEMBER);
  order.length = 0;
  flights.tickOnce(2000);
  assert.equal(order[0].kind, "save", "a row checkpoint goes first (a crash mid-tick can never leave a native hull with no row)");
  assert.equal(order[0].row.flight.phase, "docked", "the checkpoint carries the pre-tick mover state");
  assert.equal(order[1].kind, "tick", "then the journey's native side effects (spawn/adopt/cleanup) run");
  const last = order[order.length - 1];
  assert.equal(last.kind, "save", "the post-tick save still follows");
  assert.equal(last.row.flight.phase, "virtual_transit", "it carries the tick's new state");
});

test("RV-87 advisory (a): a refused checkpoint backs the wake off by the retry floor, never re-arms at 0 ms", () => {
  const BASE = 1765000000000;
  let nowMs = BASE;
  const { flights, rows } = fixture(undefined, {
    now: () => nowMs,
    saveRow: () => ({ success: false, errorMsg: "STORE_REFUSING" }),
  });
  rows.set(MEMBER.characterID, { characterID: MEMBER.characterID, flight: { nextTransitionAtMs: BASE + 2000 } });
  flights.ensure(MEMBER);
  const scheduler = flights._testing.scheduler;
  nowMs = BASE + 2000;
  const first = scheduler._testing.fire(nowMs);
  assert.equal(first.ticked, 0, "the native tick is deferred while the store refuses");
  assert.equal(first.errors, 1, "the refusal is counted, not ticked");
  // Count the re-arms first: a mover still due at/before the instant it was
  // refused makes every scheduler wake re-fire at once. With the back-off the
  // next wake is a full floor later, so this hot loop runs zero times.
  let hotReArms = 0;
  while (flights.status().wakeAtMs <= nowMs && hotReArms < 5) {
    nowMs = flights.status().wakeAtMs;
    scheduler._testing.fire(nowMs);
    hotReArms += 1;
  }
  assert.equal(hotReArms, 0, "no re-arm at or before the refused instant (a 0 ms hot retry loop)");
  assert.equal(flights.get(MEMBER.characterID).nextTransitionAtMs, BASE + 3000,
    "the mover is backed off by CHECKPOINT_RETRY_FLOOR_MS (1000 ms), not left due in the past");
  assert.equal(flights.status().wakeAtMs, BASE + 3000, "the scheduler wakes at the backed-off time");
  // A second refusal backs off again, still by the floor.
  nowMs = BASE + 3000;
  const second = scheduler._testing.fire(nowMs);
  assert.equal(second.errors, 1, "the retry was refused again");
  assert.equal(flights.get(MEMBER.characterID).nextTransitionAtMs, BASE + 4000, "one more floor");
  assert.equal(flights.status().wakeAtMs, BASE + 4000, "the wake follows the back-off");
  flights.stop();
});
