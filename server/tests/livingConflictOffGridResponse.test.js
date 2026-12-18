"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { world, conflict } = require("./helpers/b22ConflictLine");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const recovery = require("../src/space/npc/ambientTraffic/livingFlightConflictRecovery");
const { deterministicUnit } = require("../src/space/npc/ambientTraffic/livingDeterminism");

// The real conflict engine, protection reservation and mission mover, over a
// synthetic gate line. No world or market database is opened by this fixture.
function setup({ etaMs = 90_000, guardPower = 12, enabled = true } = {}) {
  const w = world([
    ["raider", "pirate", 2, { force: 2 }],
    ["raider2", "pirate", 2, { force: 2 }],
    ["hauler", "hauler", 2, { homeCorporationID: 98190102 }],
    ["navy", "police", 1, { homeCorporationID: 98190103, force: guardPower }],
  ]);
  const { state, travel, adapters } = w;
  const destination = { systemID: 2, anchorID: 2001 };
  const counts = { dispatch: 0, claims: 0, power: new Map() };
  for (const f of Object.values(state.flights)) {
    const a = state.actors[f.flightID];
    Object.assign(a, { flightID: f.flightID, corporationID: f.homeCorporationID,
      factionID: f.family === "pirate" ? 500012 : 500001, homeStationID: 100,
      survivabilityProfile: { combatPower: 0 } });
    f.operationalBaseStationID = 100;
  }
  state.corporateTerritories = { corporations: [98190102, 98190103].map(corporationID => ({
    corporationID, bases: [{ stationID: 100, systemID: 1, operatingSystemIDs: [1, 2, 3] }],
  })) };
  const assign = travel.journeys.assign;
  travel.journeys.assign = (...args) => { counts.claims++; return assign(...args); };
  const p = createProtection({ state: () => state,
    actors: f => f.actorIDs.map(id => state.actors[id]), available: () => true, mark() {},
    power(f) { counts.power.set(f.flightID, (counts.power.get(f.flightID) || 0) + 1); return f.force || 0; },
    system: () => ({ security: 0.3, factionID: 500001 }), journeys: travel.journeys,
    destination: () => destination,
  });
  const encounter = { encounterID: "offgrid-raid", phase: "active", targetSystemID: 2,
    targetAnchorID: destination.anchorID, attackerFlightID: "raider", defenderFlightID: "hauler",
    attackerFlightIDs: ["raider", "raider2"], defenderFlightIDs: ["hauler"],
    attackerActorIDs: ["raider", "raider2"], defenderActorIDs: ["hauler"],
    startsAtMs: 1_000, endsAtMs: 61_000, materialized: false, observed: false,
    participantSnapshots: {}, victimActorIDs: [], battleClass: "skirmish" };
  state.encounters = { [encounter.encounterID]: encounter };
  for (const id of [...encounter.attackerFlightIDs, ...encounter.defenderFlightIDs]) {
    state.flights[id].encounterID = encounter.encounterID;
  }
  Object.assign(adapters, {
    config: { ...adapters.config, livingConflictOffGridResponseEnabled: enabled },
    getSecurity: () => 0.3, isLossEligibleActor: () => true,
    isSystemObserved: () => false,
    responsePower: f => p.power(f),
    dispatchResponse(e, now, options) {
      counts.dispatch++;
      let tooFar = false;
      const guard = p.response(e, destination, now, { ...options, acceptCandidate() {
        if (options?.virtual && now + etaMs > options.latestArrivalAtMs) {
          tooFar = true;
          return false;
        }
        return true;
      } });
      if (!guard) return { success: false,
        reason: tooFar ? "offgrid-too-far" : "NO_ELIGIBLE_CAPABLE_SECURITY_FLIGHT" };
      guard.encounterID = e.encounterID;
      return { success: true, flightID: guard.flightID, actorIDs: guard.actorIDs,
        sourceSystemID: guard.currentSystemID, arrivesAtMs: now + etaMs, trackedJourney: true };
    },
    arriveResponse(e, now) {
      const guard = state.flights[e.response.flightID];
      return { success: guard.missionJourney?.status === "arrived" &&
        p.canJoinResponse(e, guard, now) };
    },
    finalizeEncounter(e, victims, now) {
      for (const f of Object.values(state.flights).filter(f => f.encounterID === e.encounterID)) {
        recovery.restoreFlightAfterConflict({ cleanupPhysicalFlight() {}, getRoute: () => null,
          getState: () => state, getReplacementMs: () => 60_000, syncActorSystem() {}, markFlightDirty() {},
          returnMissionHome: (...args) => travel.journeys.returnHome(...args),
          authorities: { handlesOwnConflictLoss: () => false },
        }, f, e, victims.includes(f.flightID), now);
      }
      return {};
    },
  });
  return { ...w, p, counts, encounter, destination, tick: at => conflict.tick(state, at, adapters) };
}

test("R1 off-grid distress reserves one opposing Navy wing, counts every attacker once and extends the fight", () => {
  const f = setup();
  f.tick(1_000);
  assert.equal(f.encounter.response?.status, "enroute");
  assert.equal(f.state.flights.navy.missionJourney.ownerID, f.encounter.encounterID);
  assert.equal(f.state.flights.navy.missionJourney.kind, "security_response");
  assert.equal(f.encounter.endsAtMs, 211_000);
  assert.equal(f.state.metrics.responsesDispatchedOffGrid, 1);
  assert.equal(f.state.flights.hauler.securityReports[0].source, "distress-virtual");
  assert.equal(f.state.flights.hauler.securityReports[0].strength, 4, "primary attacker is not counted twice");
  assert.equal(f.counts.power.get("raider"), 1);
  assert.equal(f.counts.power.get("raider2"), 1);
  for (let now = 2_000; now < 20_000; now += 1_000) f.tick(now);
  assert.equal(f.counts.dispatch, 1);
  assert.equal(f.counts.claims, 1, "repeated ticks reserve no second wing");
  assert.equal(f.encounter.materialized, false);
  assert.notEqual(f.encounter.distressBeaconActive, true);
});

// A seed with a real casualty and no reciprocal casualty: adding police changes
// which side loses, without relying on a statistical sample.
const outcomeID = Array.from({ length: 100 }, (_, n) => `offgrid-outcome-${n}`).find(id =>
  deterministicUnit(id, "side") >= 0.22 && deterministicUnit(id, "side") < 0.9 &&
  deterministicUnit(id, "casualty") < 0.62 && deterministicUnit(id, "reciprocal-casualty") >= 0.12 &&
  deterministicUnit(id, "additional-victim", 1) >= 0.42);
function outcomeFixture() {
  assert.ok(outcomeID);
  const f = setup();
  delete f.state.encounters[f.encounter.encounterID];
  f.encounter.encounterID = outcomeID;
  f.state.encounters[outcomeID] = f.encounter;
  for (const flight of Object.values(f.state.flights).filter(x => x.encounterID)) flight.encounterID = outcomeID;
  return f;
}

test("R2 an arrived response changes the deterministic loser; response hulls are never virtual victims", () => {
  const f = outcomeFixture();
  const baseline = conflict._testing.chooseVirtualVictims(f.state, f.encounter, f.adapters);
  assert.deepEqual(baseline, ["hauler"]);
  f.encounter.response = { status: "arrived", flightID: "navy", actorIDs: ["navy"], arrivedAtMs: 20_000 };
  f.tick(f.encounter.endsAtMs);
  assert.equal(f.encounter.phase, "resolved");
  assert.ok(f.encounter.victimActorIDs.every(id => id.startsWith("raider")), "the police change the loser to the attackers");
  assert.equal(f.encounter.victimActorIDs.length, 1);
});

test("R3 en-route and future arrival responses preserve dev casualties and return home on resolution", () => {
  for (const response of [{ status: "enroute", arrivesAtMs: 999_000 },
    { status: "arrived", arrivedAtMs: 999_000 }]) {
    const f = outcomeFixture();
    const before = conflict._testing.chooseVirtualVictims(f.state, f.encounter, f.adapters);
    assert.equal(f.travel.journeys.assign("navy", { ownerID: outcomeID, kind: "security_response",
      destination: f.destination }, 1_000).success, true);
    f.state.flights.navy.encounterID = outcomeID;
    f.encounter.response = { ...response, flightID: "navy", actorIDs: ["navy"], trackedJourney: true };
    f.tick(f.encounter.endsAtMs);
    assert.deepEqual(f.encounter.victimActorIDs, before);
    assert.ok(f.state.flights.navy.missionJourney.pending.returning);
    assert.ok(Object.values(f.state.flights).every(x => !x.encounterID));
  }
});

test("R4 a virtual response past the five-minute cap leaves no claim or journey and stays reservable in the same pass", () => {
  const f = setup({ etaMs: 360_001 });
  f.tick(1_000);
  assert.equal(f.encounter.response?.status, "unavailable");
  assert.equal(f.encounter.response.reason, "offgrid-too-far");
  assert.equal(f.encounter.endsAtMs, 61_000);
  assert.equal(f.state.metrics.responsesUnavailable, 1);
  assert.equal(Number(f.state.metrics.responsesDispatchedOffGrid || 0), 0);
  assert.equal(f.state.metrics.responsesOffGridTooFar, 1);
  assert.equal(f.state.flights.navy.missionJourney, undefined);
  assert.ok(!f.state.flights.navy.encounterID);
  f.tick(2_000);
  assert.equal(f.counts.claims, 0);
  assert.equal(f.counts.dispatch, 1);
  assert.equal(f.p.response({ ...f.encounter, encounterID: "nearby-call" }, f.destination,
    2_000, { virtual: true }), f.state.flights.navy, "another call can use the guard immediately");
  assert.equal(f.counts.claims, 1);
});

test("R4 boundary a response at exactly five minutes after the window is kept", () => {
  const f = setup({ etaMs: 360_000 });
  f.tick(1_000);
  assert.equal(f.encounter.response?.status, "enroute");
  assert.equal(f.encounter.endsAtMs, 481_000);
});

test("R4b a rejected late candidate leaves a nearer candidate available to the same reservation", () => {
  const f = setup();
  const next = structuredClone(f.state.flights.navy);
  next.flightID = "navy-2"; next.actorIDs = ["navy-2"];
  f.state.flights[next.flightID] = next;
  f.state.actors["navy-2"] = { ...f.state.actors.navy, actorID: "navy-2", flightID: "navy-2" };
  const guard = f.p.response(f.encounter, f.destination, 1_000,
    { virtual: true, acceptCandidate: g => g.flightID !== "navy" });
  assert.equal(guard, next);
  assert.equal(f.state.flights.navy.missionJourney, undefined);
  assert.equal(f.counts.claims, 1);
});

test("R5 absent, weak, out-of-range or attacker-friendly police make one unavailable response and no reservation", () => {
  for (const kind of ["absent", "weak", "out-of-range", "friendly-secondary"]) {
    const f = setup();
    if (kind === "absent") delete f.state.flights.navy;
    if (kind === "weak") f.state.flights.navy.force = 4.9; // less than (2 + 2) * 1.25
    if (kind === "out-of-range") f.state.corporateTerritories.corporations
      .find(c => c.corporationID === 98190103).bases[0].operatingSystemIDs = [1];
    if (kind === "friendly-secondary") {
      f.state.flights.raider2.homeCorporationID = 98190103;
      f.state.actors.raider2.factionID = 500001;
      // Such a mixed encounter would also be called off by the scheduler's
      // friendly-side guard. Exercise the response's independent guard too.
      assert.equal(f.p.response(f.encounter, f.destination, 1_000, { virtual: true }), null);
      assert.equal(f.counts.claims, 0);
      continue;
    }
    f.tick(1_000); f.tick(2_000);
    assert.equal(f.encounter.response?.status, "unavailable", kind);
    assert.equal(f.counts.claims, 0, kind);
    assert.equal(f.counts.dispatch, 1, kind);
    assert.equal(f.encounter.endsAtMs, 61_000, kind);
  }
});

test("R6 observing an en-route response materialises the fight without a second dispatch", () => {
  const f = setup();
  f.tick(1_000);
  assert.equal(f.encounter.response?.status, "enroute");
  let materialisations = 0;
  f.adapters.isSystemObserved = () => true;
  f.adapters.materializeEncounter = () => { materialisations++; return { success: true }; };
  f.tick(2_000); f.tick(3_000);
  assert.equal(f.encounter.materialized, true);
  assert.equal(materialisations, 1);
  assert.equal(f.counts.dispatch, 1);
  assert.equal(f.counts.claims, 1);
});

test("R6b unavailable and lost virtual responses each allow exactly one normal beacon response when observed", () => {
  for (const status of ["unavailable", "lost"]) {
    const f = setup({ guardPower: 1 });
    f.tick(1_000);
    assert.equal(f.encounter.response?.status, "unavailable");
    assert.equal(f.encounter.response.virtual, true);
    if (status === "lost") {
      // A retained lost response may name a wing no longer in the flight table.
      f.encounter.response = { ...f.encounter.response, status: "lost",
        flightID: "prior-lost-wing", actorIDs: [], reason: "response-wing-lost" };
    }
    f.state.flights.navy.force = 12;
    f.adapters.isSystemObserved = () => true;
    f.adapters.materializeEncounter = () => {
      for (const id of f.encounter.attackerFlightIDs) f.state.flights[id].materialized = true;
      return { success: true };
    };
    f.adapters.activateDistress = () => ({ success: true });
    f.tick(2_000); f.tick(3_000);
    assert.equal(f.encounter.response.status, "enroute", `${status} permits a beacon retry`);
    assert.equal(f.encounter.response.virtual, false);
    assert.equal(f.state.flights.hauler.securityReports[0].source, "distress");
    assert.equal(f.counts.dispatch, 2, "one virtual attempt and one beacon attempt");
    assert.equal(f.counts.claims, 1);
  }
});

test("P1 a burst of twenty off-grid encounters dispatches at most eight per pass and drains in order", () => {
  const f = setup();
  const ids = Array.from({ length: 20 }, (_, i) => `burst-${i}`);
  f.state.encounters = Object.fromEntries(ids.map((id, i) => [id,
    { ...structuredClone(f.encounter), encounterID: id, scheduledAtMs: i + 1 }]).reverse());
  const seen = [];
  f.adapters.responseDispatchNow = () => 0;
  f.adapters.dispatchResponse = e => { seen.push(e.encounterID); return { success: false }; };
  f.tick(1_000);
  assert.deepEqual(seen, ids.slice(0, 8));
  assert.ok(ids.slice(8).every(id => !f.state.encounters[id].response));
  f.tick(2_000);
  assert.deepEqual(seen, ids.slice(0, 16));
  f.tick(3_000);
  assert.deepEqual(seen, ids);
});

test("P4 off-grid dispatch stops after its five-millisecond budget, always attempts one, and resumes FIFO next pass", () => {
  for (const costMs of [3, 20]) {
    const f = setup();
    const ids = Array.from({ length: 20 }, (_, i) => `budget-${i}`);
    f.state.encounters = Object.fromEntries(ids.map((id, i) => [id,
      { ...structuredClone(f.encounter), encounterID: id, scheduledAtMs: i + 1 }]));
    let clock = 0;
    const seen = [];
    f.adapters.responseDispatchNow = () => clock;
    f.adapters.dispatchResponse = e => {
      seen.push(e.encounterID); clock += costMs; return { success: false };
    };
    const perPass = costMs === 3 ? 2 : 1;
    f.tick(1_000);
    assert.deepEqual(seen, ids.slice(0, perPass));
    assert.ok(ids.slice(perPass).every(id => !f.state.encounters[id].response));
    f.tick(2_000);
    assert.deepEqual(seen, ids.slice(0, perPass * 2));
    for (let pass = 3; seen.length < ids.length; pass++) {
      const before = seen.length, started = clock;
      f.tick(pass * 1_000);
      assert.ok(seen.length - before >= 1 && seen.length - before <= 8);
      assert.ok(clock - started <= 5 + costMs, "only the last indivisible attempt can overrun");
      assert.deepEqual(seen, ids.slice(0, Math.min(perPass * pass, ids.length)));
    }
    assert.deepEqual(seen, ids, "every deferred raid is eventually attempted once in order");
  }
});

test("P2 virtual response cost over a 5000-pilot synthetic roster", t => {
  const f = setup();
  for (let i = 0; i < 1249; i++) {
    const id = `roster-${String(i).padStart(4, "0")}`;
    const police = i % 4 === 0;
    const template = police ? f.state.flights.navy : f.state.flights.hauler;
    const flight = structuredClone(template);
    flight.flightID = id;
    delete flight.encounterID;
    flight.actorIDs = Array.from({ length: 4 }, (_, n) => `${id}-${n}`);
    for (const actorID of flight.actorIDs) f.state.actors[actorID] = {
      ...(police ? f.state.actors.navy : f.state.actors.hauler), actorID, flightID: id,
    };
    f.state.flights[id] = flight;
  }
  assert.equal(Object.keys(f.state.actors).length, 5000);
  const { performance } = require("node:perf_hooks");
  const samples = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const guard = f.p.response({ ...f.encounter, encounterID: `cost-${i}` }, f.destination,
      1_000, { virtual: true });
    samples.push(performance.now() - start);
    assert.ok(guard, "each request reserves a distinct capable wing");
  }
  samples.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ pilots: 5000, flights: Object.keys(f.state.flights).length,
    samples: samples.length, p50Ms: samples[9], maxMs: samples.at(-1),
    claims: f.counts.claims, note: "synthetic gate-line timings; not a live tick-latency claim" }));
  assert.equal(f.counts.claims, 20);
});

test("R7 save/reload while en route resumes the real journey and keeps one response", () => {
  const f = outcomeFixture();
  f.tick(1_000);
  assert.equal(f.encounter.response?.status, "enroute");
  f.advance(5_000);
  assert.equal(f.encounter.response.status, "enroute", "save while the journey is still outbound");
  const saved = JSON.stringify(f.state);
  const restored = setup();
  // Replace every saved record, retaining only the fixture's injected ports.
  for (const key of Object.keys(restored.state)) delete restored.state[key];
  Object.assign(restored.state, JSON.parse(saved));
  const e = restored.state.encounters[outcomeID];
  const guard = restored.state.flights.navy;
  assert.equal(guard.missionJourney.ownerID, outcomeID);
  restored.advanceUntil(() => e.response.status === "arrived");
  assert.equal(e.response.status, "arrived");
  restored.advanceUntil(() => e.phase === "resolved");
  assert.equal(e.phase, "resolved");
  assert.ok(e.victimActorIDs.length > 0 && e.victimActorIDs.every(id => id.startsWith("raider")));
  assert.equal(restored.counts.dispatch, 0, "reload never reserves another response");
  assert.ok(Object.values(restored.state.flights).every(x => !x.encounterID));
});

test("R8 disabling off-grid responses preserves dev behaviour and the materialised dispatch path", () => {
  const control = outcomeFixture();
  control.adapters.config.livingConflictOffGridResponseEnabled = false;
  control.tick(control.encounter.endsAtMs);
  assert.deepEqual(control.encounter.victimActorIDs, ["hauler"], "the unchanged dev seed still loses its defender");
  assert.equal(control.encounter.response, undefined);
  assert.equal(control.counts.dispatch, 0);
  const f = setup({ enabled: false });
  f.tick(1_000);
  assert.equal(f.encounter.response, undefined);
  assert.equal(f.counts.claims, 0);
  assert.equal(f.counts.dispatch, 0);
  f.encounter.materialized = true;
  f.encounter.distressBeaconActive = true;
  for (const id of f.encounter.attackerFlightIDs) f.state.flights[id].materialized = true;
  f.adapters.isSystemObserved = () => true;
  f.tick(2_000);
  assert.equal(f.encounter.response?.status, "enroute");
  assert.equal(f.counts.claims, 1);
  assert.equal(Number(f.state.metrics.responsesDispatchedOffGrid || 0), 0);
  assert.equal(f.state.flights.hauler.securityReports[0].source, "distress");

  // Saved insertion order can differ from scheduled time. Switch OFF retains
  // dev's watched-request order, including which competing raid gets the wing.
  const ordered = setup({ enabled: false });
  const ids = ["watched-later-first", "watched-earlier-second"];
  ordered.state.encounters = Object.fromEntries(ids.map((id, i) => [id, {
    ...structuredClone(ordered.encounter), encounterID: id,
    scheduledAtMs: 20 - i * 10, materialized: true, distressBeaconActive: true,
  }]));
  ordered.adapters.isSystemObserved = () => true;
  for (const id of ordered.encounter.attackerFlightIDs) ordered.state.flights[id].materialized = true;
  const seen = [], dispatch = ordered.adapters.dispatchResponse;
  ordered.adapters.dispatchResponse = (...args) => {
    seen.push(args[0].encounterID);
    return dispatch(...args);
  };
  ordered.tick(1_000);
  assert.deepEqual(seen, ids, "switch OFF preserves dev insertion order for competing watched requests");
  assert.equal(ordered.state.encounters[ids[0]].response?.status, "enroute");
  assert.equal(ordered.state.encounters[ids[1]].response?.status, "unavailable");
  assert.equal(ordered.counts.claims, 1);
  assert.equal(ordered.state.flights.navy.encounterID, ids[0]);
});

test("R8 the production config schema exposes a default-on operator kill switch", () => {
  const entry = require("../src/config/schema/xeve").find(x => x.key === "livingConflictOffGridResponseEnabled");
  assert.ok(entry);
  assert.equal(entry.defaultValue, true);
  assert.equal(entry.envType, "boolean");
  assert.equal(entry.envVar, "EVEJS_LIVING_CONFLICT_OFF_GRID_RESPONSE_ENABLED");
});

test("Perf R6 a capped readiness search counts as unavailable with the no-ready-wing-near metric", () => {
  const f = setup();
  f.adapters.dispatchResponse = () => ({ success: false, status: "unavailable", reason: "no-ready-wing-near" });
  f.tick(1_000);
  assert.equal(f.encounter.response?.reason, "no-ready-wing-near");
  assert.equal(f.state.metrics.responsesUnavailable, 1);
  assert.equal(f.state.metrics.responsesNoReadyWingNear, 1);
  assert.equal(f.state.metrics.responsesOffGridTooFar, 0);
});

// b25 owner defaults (15 Nov: raid mix 0.6 / police-raid cap 1 / any lowsec / 3 wings). Whole-world cost
// guard (#285 dispatch budget): the shipped defaults leave the per-pass cap of 8 and the 5 ms budget as
// they were, and looking at up to 3 wings adds at most 2 wings' checks per response.
const B25_KEYS = ["livingConflictCivilianRaidShare", "livingConflictPoliceRaidMaxActive",
  "livingConflictEmpireLowsecResponseAnyLowsec", "livingConflictResponseMaxCandidates"];
const b25Defaults = () => Object.fromEntries(require("../src/config/schema")
  .filter(entry => B25_KEYS.includes(entry.key)).map(entry => [entry.key, entry.defaultValue]));

test("P1b with the b25 shipped defaults a burst still dispatches at most eight per pass, oldest first", () => {
  assert.equal(Object.keys(b25Defaults()).length, 4);
  const f = setup();
  Object.assign(f.adapters.config, b25Defaults());
  const ids = Array.from({ length: 20 }, (_, i) => `b25-burst-${i}`);
  f.state.encounters = Object.fromEntries(ids.map((id, i) => [id,
    { ...structuredClone(f.encounter), encounterID: id, scheduledAtMs: i + 1 }]).reverse());
  const seen = [];
  f.adapters.responseDispatchNow = () => 0;
  f.adapters.dispatchResponse = e => { seen.push(e.encounterID); return { success: false }; };
  f.tick(1_000);
  assert.deepEqual(seen, ids.slice(0, 8));
  let clock = 0;
  const g = setup();
  Object.assign(g.adapters.config, b25Defaults());
  g.state.encounters = Object.fromEntries(ids.map((id, i) => [id,
    { ...structuredClone(g.encounter), encounterID: id, scheduledAtMs: i + 1 }]));
  const timed = [];
  g.adapters.responseDispatchNow = () => clock;
  g.adapters.dispatchResponse = e => { timed.push(e.encounterID); clock += 3; return { success: false }; };
  g.tick(1_000);
  assert.deepEqual(timed, ids.slice(0, 2), "the 5 ms budget still ends the pass");
});

test("P2b next-wing search (b25 default 3) over the 5000-pilot roster: a strong first wing costs nothing extra; weak wings add at most two looks", () => {
  const roster = guardPower => {
    const f = setup({ guardPower });
    for (let i = 0; i < 1249; i++) {
      const id = `roster-${String(i).padStart(4, "0")}`;
      const police = i % 4 === 0;
      const flight = structuredClone(police ? f.state.flights.navy : f.state.flights.hauler);
      flight.flightID = id; delete flight.encounterID;
      flight.actorIDs = Array.from({ length: 4 }, (_, n) => `${id}-${n}`);
      for (const actorID of flight.actorIDs) f.state.actors[actorID] = {
        ...(police ? f.state.actors.navy : f.state.actors.hauler), actorID, flightID: id };
      f.state.flights[id] = flight;
    }
    return f;
  };
  const run = (guardPower, maxCandidates) => {
    const f = roster(guardPower);
    const guards = [];
    for (let i = 0; i < 20; i++) guards.push(f.p.response({ ...f.encounter, encounterID: `b25-cost-${i}` },
      f.destination, 1_000, { virtual: true, maxCandidates }));
    const powerCalls = [...f.counts.power.values()].reduce((n, v) => n + v, 0);
    return { guards, claims: f.counts.claims, powerCalls };
  };
  const strong1 = run(12, 1), strong3 = run(12, 3);
  assert.equal(strong3.claims, 20); assert.equal(strong1.claims, 20);
  assert.deepEqual(strong3.guards.map(g => g.flightID), strong1.guards.map(g => g.flightID),
    "a strong first wing is sent exactly as before");
  assert.equal(strong3.powerCalls, strong1.powerCalls, "no extra work when the first wing is strong enough");
  const weak1 = run(4.9, 1), weak3 = run(4.9, 3);
  assert.equal(weak1.claims, 0); assert.equal(weak3.claims, 0, "no wing strong enough: nothing is claimed");
  assert.ok(weak3.powerCalls <= weak1.powerCalls + 2 * 20,
    `at most two more wings looked at per response (1: ${weak1.powerCalls}, 3: ${weak3.powerCalls})`);
});
