"use strict";

require("./helpers/testEnv")();

// Item 87 fixR10 (FINAL-87-R9 X, S2, P1; owner round 10): rows read the mover maps, the saved rows and the
// journey stage, never the pay (the booking rows read the INPUT the settle reads: row.flight.intent).
//
// X  a member that a wing hands its flight to (lead window end, lead death, op draft) keeps its OWN window
//    intent: its own end (so its hull flies home on ITS window, not the lead's) and its own work owner. The
//    only thing it shares with the flight is where the hull works: the intent's system is the system the
//    hull flew to (design CORP-PRESENCE-DESIGN section 3 / P2: the settle books the system the flight flew
//    to), also for a peer that was absorbed while flying its own plan (fixR8 sweep). Rows: combat /
//    explorer / logistics, DIFFERENT windows and DIFFERENT plans; miners mirror (their intent stays none).
// S2 the carried mover is built from the real member: corp, home station and home system are set.
// P1 a refused mission leg is retried one minute later, at most ten times (the return leg: every minute),
//    never on every scheduler pass.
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

const { createCombatMissionFlight, MAX_RETRIES, RETRY_MS } = require("../src/_secondary/playerCorporations/missions/combatMissionFlight");

const S1 = HOME_SYSTEM;
const S2 = 30_000_144;
const ROLES = ["combat", "explorer", "logistics"];

// The simulation's window-start pair for a role member (playerCorpSimulation.js:1215-1228): the flight layer's
// start, then saveRoleFlightIntent(row.flight.intent) from what it returned.
function roleStart(h, rows, id, systemID, [startMs, endMs]) {
  const m = h.membersById.get(id);
  const started = h.composition.roles().startForMember(m, {
    member: m, row: rows.get(id), windowStartMs: startMs, windowEndMs: endMs, systemID, activity: "ratting", at: startMs,
  });
  if (started && started.intent) {
    const row = rows.get(id);
    rows.set(id, { ...row, flight: { ...(row.flight || {}), intent: broadcast(started.intent) } });
  }
  return started;
}
// playerCorpSimulation.js:515-522 roleIntentForWindow - the rule the settle applies to the saved intent.
function roleIntentOf(row, [startMs, endMs]) {
  const intent = row && row.flight && row.flight.intent;
  if (!intent || !(Number(intent.systemID) > 0)) return null;
  if (Number(intent.serial) && Number(intent.serial) !== Number(row.serial)) return null;
  if (Number(intent.windowStartMs) !== Number(startMs) || Number(intent.windowEndMs) !== Number(endMs)) return null;
  return intent;
}
// The system the settle books for a member that is no longer riding (playerCorpSimulation.js:1339-1341):
// wing site (none: not riding) || role intent system || planned system.
const bookedSystemOf = (rows, id, window, plannedSystem) => {
  const intent = roleIntentOf(rows.get(id), window);
  return (intent && Number(intent.systemID)) || plannedSystem;
};

// A wing of `ids` of one role. window[i] / planSystem[i] are DIFFERENT per member; each member's own window
// was opened (row + serial) before the starts, the starts run in id order like the simulation's passes.
function roleCrew(role, ids, windows, planSystems, { startOrder = ids } = {}) {
  const members = ids.map((id) => member(id, role, CENTER_A));
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  ids.forEach((id, index) => openWindow(rows, id, 7 + index, windows[index][0], windows[index][1],
    { activity: "ratting", systemID: planSystems[index] }));
  for (const id of startOrder) {
    const index = ids.indexOf(id);
    const started = roleStart(h, rows, id, planSystems[index], windows[index]);
    assert.equal(started.success, true, `${id} starts`);
  }
  // The wing reached its site and holds (the journey engine's arrived stage).
  const lead = h.flights.get(ids[0]);
  if (lead && lead.missionJourney) lead.missionJourney.status = "arrived";
  return { h, rows, travel, ids, windows, planSystems };
}
const ownIntentSnapshot = (rows, id) => broadcast(rows.get(id).flight.intent);

// What a carried survivor must look like after the wing handed its flight over. `at` = the moment of the hand-over.
function assertSurvivorKeepsOwn(ctx, id, index, label) {
  const { h, rows, windows } = ctx;
  const mover = h.flights.get(id);
  assert.ok(mover, `${label}: ${id} has a mover`);
  assert.ok(mover.missionJourney, `${label}: ${id} keeps flying with the journey`);
  const saved = rows.get(id).flight.intent;
  assert.ok(saved, `${label}: ${id}'s saved intent is there`);
  assert.equal(saved.windowEndMs, windows[index][1], `${label}: the saved intent keeps ${id}'s OWN window end`);
  assert.equal(saved.windowStartMs, windows[index][0], `${label}: ... and its own window start`);
  assert.equal(saved.serial, 7 + index, `${label}: ... and its own serial`);
  assert.equal(saved.ownerID, `corp_work:${id}`, `${label}: ... and its own work owner`);
  // A rider of a surviving wing flies on the wing's mover (its lead's own intent); the saved row is its own.
  if (Number(mover.characterID) === id) assert.equal(mover.intent.windowEndMs, windows[index][1], `${label}: the mover's intent is ${id}'s own window`);
  const roleIntent = roleIntentOf(rows.get(id), windows[index]);
  assert.ok(roleIntent, `${label}: the settle reads ${id}'s intent for ITS window (not null)`);
  assert.equal(roleIntent.systemID, S1, `${label}: ... which books the system the hull worked (the wing's), not the plan's`);
  assert.equal(bookedSystemOf(rows, id, windows[index], ctx.planSystems[index]), S1, `${label}: booking system = where the hull flew`);
  // S2: the carried mover is the real member's
  assert.equal(mover.corpID, CORP, `${label}: ${id}'s mover has its corporation`);
  assert.equal(mover.homeStationID, CENTER_A, `${label}: ... its home station`);
  assert.equal(mover.homeSystemID, HOME_SYSTEM, `${label}: ... its home system`);
}
const homeCallsOf = (ctx, from = 0, only = null) => ctx.travel.returnHome.slice(from).map((entry) => entry.flightID)
  .filter((flightID) => !only || flightID === only);

// A pilot flies home on its OWN window end: nothing before it, exactly once after it.
function assertHomeOnOwnWindow(ctx, id, index, label) {
  const { h, windows } = ctx;
  const mover = h.flights.get(id);
  const own = windows[index][1];
  const before = ctx.travel.returnHome.length;
  mover.nextTransitionAtMs = own - MINUTE;
  h.flights.tickOnce(own - MINUTE + 1000);
  assert.deepEqual(homeCallsOf(ctx, before, `corp:${id}`), [], `${label}: ${id} is NOT sent home while its own window is open`);
  mover.nextTransitionAtMs = own + 1000;
  h.flights.tickOnce(own + 2000);
  assert.deepEqual(homeCallsOf(ctx, before, `corp:${id}`), [`corp:${id}`], `${label}: ${id} flies home once, at its own window end`);
}

// ---- X: lead's window ends first (the common order), lead dies, rider drafted --------------------------------
for (const role of ROLES) {
  const W1 = [T0, T0 + 10 * MINUTE];
  const W2 = [T0 + MINUTE, T0 + 21 * MINUTE];
  const W3 = [T0 + 2 * MINUTE, T0 + 31 * MINUTE];

  test(`R28 (fixR10 X) ${role}: wing of 2, DIFFERENT windows and plans, the lead's window ends first: the survivor keeps its own window, booking and corp`, () => {
    const ctx = roleCrew(role, [201, 202], [W1, W2], [S1, S2]);
    assert.equal(ctx.h.flights.get(202).flightID, "corp_wing:201", "202 rides the wing");
    const before = ownIntentSnapshot(ctx.rows, 202);
    assert.equal(before.systemID, S1, "setup: the rider's intent names the wing's system");
    ctx.h.composition.miner().endWindow(201, W1[1]);
    assertSurvivorKeepsOwn(ctx, 202, 1, "after the lead ended");
    assert.deepEqual(ownIntentSnapshot(ctx.rows, 202), before, "the survivor's saved intent is byte-for-byte its own");
    assert.deepEqual(homeCallsOf(ctx), ["corp:201"], "only the lead flew home at its end");
    assertHomeOnOwnWindow(ctx, 202, 1, "survivor");
  });

  test(`R29 (fixR10 X) ${role}: wing of 3, the lead's window ends first: BOTH survivors (new lead + rider) keep their own window and booking`, () => {
    const ctx = roleCrew(role, [201, 202, 203], [W1, W2, W3], [S1, S2, S2]);
    assert.equal(ctx.h.flights.get(203).flightID, "corp_wing:201");
    const before = { 202: ownIntentSnapshot(ctx.rows, 202), 203: ownIntentSnapshot(ctx.rows, 203) };
    ctx.h.composition.miner().endWindow(201, W1[1]);
    assert.equal(ctx.h.flights.get(202).flightID, "corp_wing:202", "202 leads the two survivors");
    assertSurvivorKeepsOwn(ctx, 202, 1, "new lead");
    assertSurvivorKeepsOwn(ctx, 203, 2, "rider");
    assert.deepEqual(ownIntentSnapshot(ctx.rows, 202), before[202]);
    assert.deepEqual(ownIntentSnapshot(ctx.rows, 203), before[203]);
    // 202's own window ends first of the two: it flies home on ITS window, 203 keeps the wing's... its own.
    ctx.h.composition.miner().endWindow(202, W2[1]);
    assertSurvivorKeepsOwn(ctx, 203, 2, "after the new lead ended too");
    assertHomeOnOwnWindow(ctx, 203, 2, "last survivor");
  });

  test(`R30 (fixR10 X) ${role}: the LEAD dies: the survivor keeps its own window and booking`, () => {
    const ctx = roleCrew(role, [201, 202], [W1, W2], [S1, S2]);
    const before = ownIntentSnapshot(ctx.rows, 202);
    const hook = createCorpWingLossHook({
      getComposition: () => ctx.h.composition, markHullLost: () => ({ success: true }), hullOf: () => ({ typeID: 602 }),
    });
    hook(ctx.h.flights.get(201), 201, T0 + 5 * MINUTE);
    assertSurvivorKeepsOwn(ctx, 202, 1, "after the lead died");
    assert.deepEqual(ownIntentSnapshot(ctx.rows, 202), before);
    assertHomeOnOwnWindow(ctx, 202, 1, "survivor");
  });

  test(`R31 (fixR10 X) ${role}: a RIDER is drafted for an op: it flies on with its own window and booking, the lead is unchanged`, () => {
    const ctx = roleCrew(role, [201, 202], [W1, W2], [S1, S2]);
    const before = { 201: ownIntentSnapshot(ctx.rows, 201), 202: ownIntentSnapshot(ctx.rows, 202) };
    const bridge = createCorpWingsBridge(() => ctx.h.composition);
    assert.equal(bridge.breakForOp([202], { opID: 77, atMs: T0 + 2 * MINUTE }).success, true);
    assertSurvivorKeepsOwn(ctx, 202, 1, "drafted rider");
    assert.deepEqual(ownIntentSnapshot(ctx.rows, 202), before[202]);
    assert.deepEqual(ownIntentSnapshot(ctx.rows, 201), before[201], "the lead's own intent is untouched");
    assert.equal(ctx.h.flights.get(201).intent.windowEndMs, W1[1], "the lead keeps its window");
  });

  // The peer that was already flying ITS OWN plan when the lead started was absorbed (R15): its hull flew to the
  // lead's system, so after a hand-over the booking must still name that system, whatever its own intent said.
  test(`R32 (fixR10 X) ${role}: an ABSORBED peer (own plan elsewhere) is booked where its hull worked after the hand-over, on its own window`, () => {
    const W_PEER = [T0, T0 + 21 * MINUTE];
    const W_LEAD = [T0 + MINUTE, T0 + 10 * MINUTE];
    const ctx = roleCrew(role, [201, 202], [W_LEAD, W_PEER], [S1, S2], { startOrder: [202, 201] });
    assert.equal(ctx.h.flights.get(202).flightID, "corp_wing:201", "the peer was absorbed by the lead's wing");
    assert.equal(ownIntentSnapshot(ctx.rows, 202).systemID, S2, "setup: its own saved intent still names its own plan");
    ctx.h.composition.miner().endWindow(201, W_LEAD[1]);
    assertSurvivorKeepsOwn(ctx, 202, 1, "absorbed peer after the hand-over");
    assert.equal(ownIntentSnapshot(ctx.rows, 202).windowEndMs, W_PEER[1]);
    assertHomeOnOwnWindow(ctx, 202, 1, "absorbed peer");
  });
}

// ---- miners: nothing changes (they read windowIntent, the flight layer carries no role intent for them) ---------
test("R33 (fixR10 mirror) miners: a hand-over carries no role intent to the survivor; journey, owner, corp and home are the member's own", () => {
  const ids = [201, 202];
  const members = ids.map((id) => member(id, "miner", CENTER_A));
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const h = build({ members, rows, travel });
  const W = { 201: [T0, T0 + 10 * MINUTE], 202: [T0 + MINUTE, T0 + 21 * MINUTE] };
  for (const id of ids) openWindow(rows, id, 7, W[id][0], W[id][1], { activity: "mining", systemID: HOME_SYSTEM, siteID: BELT, beltID: BELT });
  for (const id of ids) assert.equal(startMiner(h.composition, h.membersById, rows, id, W[id][0]).success, true);
  assert.equal(h.flights.get(202).flightID, "corp_wing:201");
  const windowIntentBefore = broadcast(rows.get(202).flight.windowIntent);
  h.composition.miner().endWindow(201, W[201][1]);
  const mover = h.flights.get(202);
  assert.equal(mover.flightID, "corp:202");
  assert.equal(mover.missionJourney.ownerID, "corp_work:202", "its own journey");
  assert.equal(mover.intent, null, "no role intent appears on a miner's mover");
  assert.equal(rows.get(202).flight.intent == null, true, "... nor on its row");
  assert.deepEqual(broadcast(rows.get(202).flight.windowIntent), windowIntentBefore, "the frozen window plan is untouched");
  assert.equal(mover.corpID, CORP);
  assert.equal(mover.homeStationID, CENTER_A);
  assert.equal(mover.homeSystemID, HOME_SYSTEM);
  assert.deepEqual(homeCallsOf({ travel }), ["corp:201"], "only the lead flew home");
});

// ---- P1: a refused mission leg is retried, bounded, never on every pass ------------------------------------------
const { createCombatMissionFlight: makeMissionFlight } = { createCombatMissionFlight };
function missionCrew({ refuse, windowEnd = T0 + 60 * MINUTE }) {
  const members = [member(301, "combat", CENTER_A)];
  const rows = new Map();
  const travel = { assign: [], divert: [], returnHome: [] };
  const warns = [];
  const h = build({ members, rows, travel, log: { warn: (m) => warns.push(String(m)), info() {} } });
  openWindow(rows, 301, 1, T0, windowEnd, { activity: "mission", systemID: S1 });
  const refusals = { duty: refuse.duty || 0, ret: refuse.ret || 0, start: refuse.start || 0 };
  const attempts = { duty: 0, ret: 0, start: 0 };
  const view = {
    ...h.flights,
    assign: (id, req, at) => {
      const dutyLeg = req && req.destination && Number(req.destination.anchorID) === 777;
      const leg = dutyLeg ? "duty" : "start";
      attempts[leg] += 1;
      if (refusals[leg] > 0) { refusals[leg] -= 1; return { success: false, errorMsg: `JOURNEY_ROUTE_UNAVAILABLE (${leg})` }; }
      return h.flights.assign(id, req, at);
    },
    divert: (id, owner, destination, at) => {
      const returnLeg = Number(destination && destination.anchorID) === CENTER_A;
      if (returnLeg) {
        attempts.ret += 1;
        if (refusals.ret > 0) { refusals.ret -= 1; return { success: false, errorMsg: "JOURNEY_ROUTE_UNAVAILABLE (return)" }; }
      }
      return h.flights.divert(id, owner, destination, at);
    },
  };
  const mf = createCombatMissionFlight({ flights: view, dutyAnchorOf: () => ({ anchorID: 777 }), now: () => T0, log: { warn: (m) => warns.push(String(m)), info() {} } });
  let handlerCalls = 0;
  h.flights.registerRole("combat", { onTick: (m, a) => { handlerCalls += 1; return mf.onTick(m, a); } });
  const mover = h.flights.ensure(h.membersById.get(301), T0);
  mover.role = "combat";
  mover.intent = {
    activity: "mission", agentSystemID: S1, agentStationID: CENTER_A, windowEndMs: windowEnd,
    dutyUntilMs: T0 + 40 * MINUTE,
  };
  return { h, rows, travel, mover, mf, warns, attempts, calls: () => handlerCalls };
}
// Pass clock: the scheduler's own 250 ms floor granularity; a tick only happens for a due mover.
function run(ctx, fromMs, toMs, { arrive = true } = {}) {
  for (let at = fromMs; at <= toMs; at += 250) {
    // The fake journey engine arrives a leg 1 s after its assign (the harness stub holds "outbound").
    const j = ctx.h.flights.get(301).missionJourney;
    if (arrive && j && j.status === "outbound" && at >= (ctx.h.flights.get(301).nextTransitionAtMs || 0)) j.status = "arrived";
    ctx.h.flights.tickOnce(at);
  }
}
const stageOf = (ctx) => { const m = ctx.h.flights.get(301); return m.intent && m.intent.missionFlight && m.intent.missionFlight.stage; };

function toAccepted(ctx) {
  // the first leg flew and arrived at the agent's station
  const m = ctx.h.flights.get(301);
  const first = ctx.h.flights.assign(301, { ownerID: "corp_work:301", kind: "corp_mission", destination: { systemID: S1, anchorID: CENTER_A }, delayMs: 0 }, T0);
  assert.notEqual(first && first.success, false);
  m.intent = { ...m.intent, missionFlight: { stage: "to_agent", issuedAtMs: T0 } };
  m.missionJourney.status = "arrived";
  m.nextTransitionAtMs = T0 + 1000;
  ctx.h.flights.tickOnce(T0 + 1000);                // docks at the agent: accepted, wake = accept dwell
  assert.equal(stageOf(ctx), "accepted");
  assert.equal(m.phase, "docked");
  return m;
}

test("R34 (fixR10 P1) a duty assign refused once after the undock is retried a minute later and flies", () => {
  const ctx = missionCrew({ refuse: { duty: 1 } });
  const m = toAccepted(ctx);
  run(ctx, T0 + 61_000, T0 + 61_000);
  assert.equal(stageOf(ctx), "accepted", "refused: still accepted");
  assert.equal(m.phase, "undocked", "the refused attempt did undock the pilot");
  assert.equal(ctx.attempts.duty, 1);
  assert.equal(m.nextTransitionAtMs, T0 + 61_000 + RETRY_MS, "a retry wake one minute on");
  run(ctx, T0 + 61_250, T0 + 61_000 + RETRY_MS - 250);
  assert.equal(ctx.attempts.duty, 1, "no attempt before the retry wake");
  run(ctx, T0 + 61_000 + RETRY_MS, T0 + 61_000 + RETRY_MS);
  assert.equal(ctx.attempts.duty, 2, "retried");
  assert.equal(stageOf(ctx), "to_duty", "assigned this time");
  assert.ok(m.missionJourney, "and the pilot flies");
  assert.equal(ctx.h.flights.get(301).intent.missionFlight.dutyDestination.anchorID, 777);
});

test("R35 (fixR10 P1) a duty assign refused ALWAYS: at most MAX_RETRIES+1 attempts over a long window, then it holds - no spin", () => {
  const ctx = missionCrew({ refuse: { duty: 10_000 } });
  const m = toAccepted(ctx);
  const start = T0 + 61_000;
  run(ctx, start, start + 30 * MINUTE);            // 7,200 scheduler passes at 250 ms
  assert.equal(ctx.attempts.duty, MAX_RETRIES + 1, `bounded: ${MAX_RETRIES + 1} attempts, not one per pass (${ctx.attempts.duty})`);
  assert.ok(ctx.calls() <= MAX_RETRIES + 4, `the handler ran ${ctx.calls()} times over 7,200 passes`);
  assert.equal(stageOf(ctx), "accepted");
  assert.equal(m.nextTransitionAtMs, 0, "after the last try the mover is idle (never due)");
  assert.equal(m.intent.missionRetry.gaveUp, true);
  assert.equal(ctx.warns.filter((w) => /gave up the duty leg/.test(w)).length, 1, "said once");
  // restart: the count is on the saved row, so a rebuilt mover does not start over
  assert.equal(ctx.rows.get(301).flight.intent.missionRetry.attempts, MAX_RETRIES + 1, "the saved row carries the count");
});

test("R36 (fixR10 P1 sibling) the FIRST leg refused (no stage yet) is retried, bounded", () => {
  const ctx = missionCrew({ refuse: { start: 10_000 } });
  const m = ctx.mover;
  m.nextTransitionAtMs = T0 + 1000;
  run(ctx, T0 + 1000, T0 + 30 * MINUTE);
  assert.equal(ctx.attempts.start, MAX_RETRIES + 1, `bounded (${ctx.attempts.start})`);
  assert.equal(ctx.mover.intent.missionFlight, undefined, "no stage was invented");
  assert.equal(m.nextTransitionAtMs, 0);
  const ok = missionCrew({ refuse: { start: 2 } });
  ok.mover.nextTransitionAtMs = T0 + 1000;
  run(ok, T0 + 1000, T0 + 5 * MINUTE);
  assert.equal(ok.attempts.start, 3, "refused twice, assigned the third time");
  assert.ok(ok.h.flights.get(301).missionJourney, "flying");
});

test("R37 (fixR10 P1 sibling) the RETURN leg refused is retried once a minute (never given up, never every pass)", () => {
  const ctx = missionCrew({ refuse: { ret: 10_000 } });
  toAccepted(ctx);
  run(ctx, T0 + 61_000, T0 + 40 * MINUTE);           // duty point reached, held until dutyUntilMs (T0+40m)
  assert.equal(stageOf(ctx), "duty", "at the duty point");
  const from = ctx.attempts.ret;
  run(ctx, T0 + 40 * MINUTE + 250, T0 + 60 * MINUTE); // 20 minutes of refused return legs: 4,800 passes
  const tries = ctx.attempts.ret - from;
  assert.ok(tries >= 19 && tries <= 21, `one try a minute for 20 minutes, not one per pass (${tries})`);
  assert.equal(ctx.warns.filter((w) => /gave up/.test(w)).length, 0, "the return leg never gives up");
  ctx.attempts.ret = 0;
  const ok = missionCrew({ refuse: { ret: 3 } });
  toAccepted(ok);
  run(ok, T0 + 61_000, T0 + 60 * MINUTE);
  assert.ok(["return", "delivered"].includes(stageOf(ok)), `after three refusals it returned (${stageOf(ok)})`);
  assert.equal(ok.attempts.ret, 4);
});


// ===== fixR11 (FINAL-87-R10 M + A; owner round 11) =========================================================
// M  a mission pilot's flight is steered by the mission handler only while nobody else owns it: an op claim
//    (mover.opID) or a journey the handler did not start is never diverted (stage "accepted" and "duty"), and no
//    leg is started or retried after the pilot's own window end.
// A  a multi-member wing mover never flies home on ONE member's window end; it goes home when its LAST member's
//    window has ended (the settle's hand-over normally splits it before that).
// O  (sweep) an op-claimed flight is not sent home by the window end (duty tick, settle's endWindow).
const RALLY = { systemID: S2, anchorID: 999 };
const OWN = "corp_work:301";
const divertsTo = (ctx, anchorID) => ctx.travel.divert.filter((entry) => Number(entry.destination.anchorID) === anchorID);
// The op's rally flight on the mission pilot's mover, as issueFlightRally leaves it: the claim, then the journey.
function opRally(ctx, at) {
  assert.equal(ctx.h.flights.claimOp(301, 55).success, true);
  assert.equal(ctx.h.flights.assign(301, { ownerID: OWN, kind: "corp_op", destination: RALLY, delayMs: 0 }, at).success, true);
}

test("R38 (fixR11 M-B) an op rally assigned during the accept dwell is never diverted to the duty point", () => {
  const ctx = missionCrew({ refuse: {} });
  const m = toAccepted(ctx);                       // docked at the agent, accept due at T0+61 s
  opRally(ctx, T0 + 30_000);
  run(ctx, T0 + 30_000, T0 + 125_000, { arrive: false });
  assert.deepEqual(divertsTo(ctx, 777), [], "the duty point never got the pilot");
  assert.equal(divertsTo(ctx, 999).length + divertsTo(ctx, CENTER_A).length, 0, "no divert at all");
  assert.equal(stageOf(ctx), "accepted", "the mission waits");
  assert.equal(m.missionJourney.destination.anchorID, 999, "the pilot still flies the rally");
  assert.equal(m.opID, 55);
});

test("R39 (fixR11 M-C) an op rally assigned while a refused duty leg waits for its retry is never diverted", () => {
  const ctx = missionCrew({ refuse: { duty: 1 } });
  const m = toAccepted(ctx);
  run(ctx, T0 + 61_000, T0 + 61_000);              // refused once: undocked, retry armed
  assert.equal(m.phase, "undocked");
  opRally(ctx, T0 + 70_000);
  run(ctx, T0 + 70_000, T0 + 200_000, { arrive: false });
  assert.deepEqual(divertsTo(ctx, 777), [], "the retry did not take the pilot off the rally");
  assert.equal(stageOf(ctx), "accepted");
  assert.equal(m.missionJourney.destination.anchorID, 999);
});

test("R40 (fixR11 M journey guard) a journey on an 'accepted' pilot that is not the handler's (op released, claim cleared) is not diverted either", () => {
  const ctx = missionCrew({ refuse: {} });
  const m = toAccepted(ctx);
  opRally(ctx, T0 + 30_000);
  ctx.h.flights.clearOp(301);                      // the op's release: claim gone, the journey it started still flies
  assert.equal(m.opID, null);
  run(ctx, T0 + 30_000, T0 + 125_000, { arrive: false });
  assert.deepEqual(divertsTo(ctx, 777), [], "the foreign journey is not diverted to the duty point");
  assert.equal(stageOf(ctx), "accepted");
  assert.equal(m.missionJourney.destination.anchorID, 999);
});

test("R41 (fixR11 M-duty) an op rally taken while the pilot sits at the duty point is not turned to the agent station at the run's end", () => {
  const ctx = missionCrew({ refuse: {} });
  const m = toAccepted(ctx);
  run(ctx, T0 + 61_000, T0 + 30 * MINUTE);
  assert.equal(stageOf(ctx), "duty", "setup: at the duty point");
  // the emergency draft: claim + divert to the rally (the harness journey engine records the divert only)
  assert.equal(ctx.h.flights.claimOp(301, 55).success, true);
  m.missionJourney = { ...m.missionJourney, destination: RALLY, status: "outbound" };
  const before = ctx.travel.divert.length;
  run(ctx, T0 + 30 * MINUTE + 250, T0 + 45 * MINUTE, { arrive: false });
  assert.equal(ctx.travel.divert.length, before, "no divert after the op took the flight");
  assert.equal(stageOf(ctx), "duty");
  assert.equal(m.missionJourney.destination.anchorID, 999);
  // the op is released (claim cleared) while its journey home still flies: still not ours
  ctx.h.flights.clearOp(301);
  run(ctx, T0 + 45 * MINUTE + 250, T0 + 50 * MINUTE, { arrive: false });
  assert.equal(ctx.travel.divert.length, before, "a journey that is not the duty point's is not diverted");
});

test("R42 (fixR11 M-window) a refused duty leg is not retried once the pilot's own window is over: idle, said once", () => {
  const windowEnd = T0 + 3 * MINUTE;
  const ctx = missionCrew({ refuse: { duty: 10_000 }, windowEnd });
  const m = toAccepted(ctx);
  run(ctx, T0 + 61_000, windowEnd + 20 * MINUTE);
  assert.ok(ctx.attempts.duty >= 2 && ctx.attempts.duty <= 3, `tried while the window was open, then stopped (${ctx.attempts.duty})`);
  assert.equal(m.nextTransitionAtMs, 0, "idle after the window end");
  assert.equal(ctx.warns.filter((w) => /window is over/.test(w)).length, 1, "said once");
  // even a journey engine that now says yes is not asked after the window end
  const asked = ctx.attempts.duty;
  ctx.attempts.duty = 0;
  m.nextTransitionAtMs = windowEnd + 21 * MINUTE;
  run(ctx, windowEnd + 21 * MINUTE, windowEnd + 25 * MINUTE);
  assert.equal(ctx.attempts.duty, 0, `no attempt after the window end (was ${asked} before)`);
  assert.equal(m.missionJourney, null, "the pilot flies no mission run after its window");
  assert.equal(ctx.rows.get(301).flight.intent.missionRetry.gaveUp, true, "saved: a restart does not retry or warn again");
});

test("R43 (fixR11 M-window, first leg) a refused FIRST leg is not retried after the window end", () => {
  const windowEnd = T0 + 3 * MINUTE;
  const ctx = missionCrew({ refuse: { start: 10_000 }, windowEnd });
  ctx.mover.nextTransitionAtMs = T0 + 1000;
  run(ctx, T0 + 1000, windowEnd + 20 * MINUTE);
  assert.ok(ctx.attempts.start >= 3 && ctx.attempts.start <= 4, `bounded by the window (${ctx.attempts.start})`);
  assert.equal(ctx.mover.nextTransitionAtMs, 0);
  assert.equal(ctx.warns.filter((w) => /window is over/.test(w)).length, 1);
  assert.equal(ctx.mover.missionJourney, null);
});

// ---- A: a wing's mover and one member's window end ------------------------------------------------------------
const tickWingAt = (ctx, leadID, at) => { ctx.h.flights.get(leadID).nextTransitionAtMs = at - 500; ctx.h.flights.tickOnce(at); };
for (const role of ROLES) {
  const W1 = [T0, T0 + 10 * MINUTE];
  const W2 = [T0 + MINUTE, T0 + 21 * MINUTE];
  const W3 = [T0 + 2 * MINUTE, T0 + 31 * MINUTE];

  test(`R44 (fixR11 A) ${role}: the wing mover's 60 s tick lands between the lead's window end and its settle: the wing does NOT go home; the rider flies on to its own end`, () => {
    const ctx = roleCrew(role, [201, 202], [W1, W2], [S1, S2]);
    assert.equal(ctx.h.flights.get(202).flightID, "corp_wing:201");
    tickWingAt(ctx, 201, W1[1] + 1000);              // the corp scheduler pass runs before the sim settles the lead
    assert.deepEqual(homeCallsOf(ctx), [], "no returnHome on the lead's window end");
    ctx.h.composition.miner().endWindow(201, W1[1] + 3000);   // the lead's settle hand-over
    assert.deepEqual(homeCallsOf(ctx), ["corp:201"], "only the lead flew home (its own solo copy)");
    assertSurvivorKeepsOwn(ctx, 202, 1, "rider after the late settle");
    assert.equal(ctx.h.flights.get(202).phase !== "mission_returning", true, "the rider is not on its way home");
    assertHomeOnOwnWindow(ctx, 202, 1, "rider");
  });

  test(`R45 (fixR11 A) ${role}: a wing of 3, a tick after the first and the second window end: still no wing returnHome; the last member goes home on its own end`, () => {
    const ctx = roleCrew(role, [201, 202, 203], [W1, W2, W3], [S1, S2, S2]);
    tickWingAt(ctx, 201, W1[1] + 1000);
    assert.deepEqual(homeCallsOf(ctx), []);
    tickWingAt(ctx, 201, W2[1] + 1000);              // the settle of the lead never came: still W3 members
    assert.deepEqual(homeCallsOf(ctx), [], "two of three windows over: the wing stays");
  });

  test(`R46 (fixR11 A mirror) ${role}: the LAST member's window end sends the whole wing home once (the backstop for a settle that did not come), and a SOLO flight still goes home at its own end`, () => {
    const ctx = roleCrew(role, [201, 202], [W1, W2], [S1, S2]);
    tickWingAt(ctx, 201, W2[1] - 1000);
    assert.deepEqual(homeCallsOf(ctx), [], "before the last end");
    tickWingAt(ctx, 201, W2[1] + 1000);
    assert.deepEqual(homeCallsOf(ctx), ["corp_wing:201"], "the last member's end: home, once");
    const solo = roleCrew(role, [301], [W1], [S1]);
    solo.h.flights.get(301).nextTransitionAtMs = W1[1] - MINUTE; solo.h.flights.tickOnce(W1[1] - MINUTE + 1000);
    assert.deepEqual(homeCallsOf(solo), [], "solo: not before its end");
    tickWingAt(solo, 301, W1[1] + 1000);
    assert.deepEqual(homeCallsOf(solo), ["corp:301"], "solo: home at its own window end (unchanged)");
  });
}

// ---- O: an op-claimed flight is not sent home by a window end -------------------------------------------------
for (const role of ROLES) {
  test(`R47 (fixR11 O) ${role}: a flight an op has claimed (parked at the rally) is not sent home by the duty tick or the settle's window end; after the release it is`, () => {
    const W1 = [T0, T0 + 10 * MINUTE];
    const ctx = roleCrew(role, [201], [W1], [S1]);
    assert.equal(ctx.h.flights.claimOp(201, 77).success, true);
    tickWingAt(ctx, 201, W1[1] + 1000);
    assert.deepEqual(homeCallsOf(ctx), [], "the duty tick leaves the op's flight");
    const ended = ctx.h.composition.miner().endWindow(201, W1[1] + 3000);
    assert.notEqual(ended && ended.success, false);
    assert.deepEqual(homeCallsOf(ctx), [], "the settle's window end leaves the op's flight");
    ctx.h.flights.clearOp(201);                      // the op's release
    tickWingAt(ctx, 201, W1[1] + 61_000);
    assert.deepEqual(homeCallsOf(ctx), ["corp:201"], "without a claim the window end sends it home (unchanged)");
  });
}

// ---- M: the op claimed the pilot but gave it no journey (already docked AT the rally station, or the rally leg was
// refused and waits for the op's own retry): nothing may undock it or start a mission leg ---------------------------
test("R48 (fixR11 M claim without journey) an op claim on a pilot docked at the rally station (the agent's station) is not undocked into a mission run", () => {
  const ctx = missionCrew({ refuse: {} });
  const m = toAccepted(ctx);                       // docked at CENTER_A, accept due at T0+61 s
  assert.equal(ctx.h.flights.claimOp(301, 55).success, true);   // issueFlightRally: docked at the rally, no journey
  run(ctx, T0 + 30_000, T0 + 10 * MINUTE);
  assert.equal(m.phase, "docked", "still docked at the rally station");
  assert.equal(ctx.attempts.duty, 0, "no mission leg was started");
  assert.equal(m.missionJourney, null);
  assert.equal(stageOf(ctx), "accepted");
  // the op's release: with the claim gone the mission resumes from the next wake
  ctx.h.flights.clearOp(301);
  m.nextTransitionAtMs = T0 + 11 * MINUTE;
  run(ctx, T0 + 11 * MINUTE, T0 + 11 * MINUTE);
  assert.equal(ctx.attempts.duty, 1, "released: the mission leg is tried");
});

// ---- restart: the claim and the mission state are on the saved row; a rebuilt mover holds the same way -----------
test("R49 (fixR11 restart) after a restart the rebuilt mover still holds the op's flight (claim + journey come back from the row)", () => {
  const ctx = missionCrew({ refuse: {} });
  const m = toAccepted(ctx);
  opRally(ctx, T0 + 30_000);
  // a second engine over the same rows: the production restart (ensure() rebuilds the mover from row.flight)
  const travel2 = { assign: [], divert: [], returnHome: [] };
  const h2 = build({ members: [member(301, "combat", CENTER_A)], rows: ctx.rows, travel: travel2 });
  const mf2 = createCombatMissionFlight({ flights: h2.flights, dutyAnchorOf: () => ({ anchorID: 777 }), now: () => T0, log: { warn() {}, info() {} } });
  h2.flights.registerRole("combat", { onTick: (mv, at) => mf2.onTick(mv, at) });
  const m2 = h2.flights.ensure(h2.membersById.get(301), T0 + 40_000);
  assert.equal(m2.opID, 55, "the claim survived the restart");
  assert.ok(m2.missionJourney, "the rally journey survived");
  assert.equal(m2.intent.missionFlight.stage, "accepted");
  m2.role = "combat";
  m2.nextTransitionAtMs = T0 + 61_000;
  for (let at = T0 + 61_000; at <= T0 + 125_000; at += 250) h2.flights.tickOnce(at);
  assert.equal(travel2.divert.length, 0, "no divert after the restart");
  assert.equal(m2.missionJourney.destination.anchorID, 999);
  assert.equal(m, ctx.h.flights.get(301), "(the first engine is the one before the restart)");
});
