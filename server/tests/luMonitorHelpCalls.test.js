"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const inspector = require("../src/space/npc/ambientTraffic/livingUniverseInspector");
const bridge = require("../src/_secondary/luMonitor/server").__testing;
const NOW = 1_770_000_000_000;

function fixture() {
  const wings = new Map([
    ["travelling", { flightID: "travelling", role: "hunt", state: "travelling", wave: 1,
      dest: { systemID: 3, anchorID: 100 }, etaAtMs: NOW + 90_000 }],
    ["landed", { flightID: "landed", role: "hunt", state: "landed", arrived: true, dest: { systemID: 3 } }],
    ["fighting", { flightID: "fighting", role: "hunt", state: "fighting", engagedSystem: 3, dest: { systemID: 3 } }],
  ]);
  const call = { id: "call-1", kind: "player", factionID: 500010, label: "c42",
    members: new Set([42]), attacker: { characterID: 42, systemID: 3 }, attackSystemID: 3,
    firstVictim: "worker", victims: new Map([["worker", "miner"]]), openedAtMs: NOW - 30_000,
    waveIndex: 1, nextWaveAtMs: NOW + 15_000, state: "live", endReason: "", wings, failedWings: new Map() };
  const calls = [call, { ...call, id: "npc-call", kind: "npc", members: new Set(),
    attacker: { characterID: 0, systemID: 3 }, attackerFlightID: "npc", wings: new Map() }];
  const flights = {
    worker: { flightID: "worker", homeCorporationID: 10, family: "mining", currentSystemID: 3 },
    travelling: { flightID: "travelling", homeCorporationID: 10, family: "police", currentSystemID: 1,
      missionJourney: { status: "outbound", systemIDs: [1, 2, 3], dueAtMs: NOW + 999_000, destination: { systemID: 3 } } },
    landed: { flightID: "landed", currentSystemID: 3 },
    fighting: { flightID: "fighting", currentSystemID: 3 },
  };
  const manager = { list: () => calls };
  const lookedUp = [];
  const seams = {
    livingUniverse: { inspect: {
      listHelpCalls: (options, now) => inspector.listHelpCalls(manager, options, now),
      getFlightByID(id) { lookedUp.push(id); return flights[id] || null; },
      listFlights() { throw new Error("Help calls must not scan flights"); },
      listTerritorialActivity() { throw new Error("Help calls must not walk territorial activity"); },
    } },
    sessionRegistry: { getSessions: () => [{ characterID: 42, characterName: "Owner Pilot" }] },
    worldData: { getSolarSystemByID: id => ({ solarSystemName: ["", "Start", "Middle", "Target"][id], security: 0.1 }) },
    corporations: { getCorporationPublicInfo: () => ({ corporationName: "Caller Corp", factionID: 500010 }) },
  };
  return { call, calls, manager, flights, seams, lookedUp };
}

test("help-call getter filters NPC attackers and returns detached plain rows", () => {
  const f = fixture();
  const before = structuredClone(f.calls);
  const result = inspector.listHelpCalls(f.manager, {}, NOW);
  assert.equal(result.available, true);
  assert.deepEqual(result.calls.map(row => row.id), ["call-1"]);
  assert.deepEqual(result.calls[0].members, [42]);
  assert.deepEqual(result.calls[0].victims, [{ flightID: "worker", role: "miner" }]);
  assert.equal(JSON.parse(JSON.stringify(result)).calls[0].wings.length, 3);
  result.calls[0].wings[0].dest.systemID = 99;
  result.calls[0].members.push(99);
  assert.deepEqual(f.calls, before, "GET must not expose references to the manager");
  assert.equal(inspector.listHelpCalls(f.manager, { all: true }, NOW).calls.length, 2);
});

test("Help calls joins names, states, stored route jumps and the wing's preferred ETA", () => {
  const f = fixture();
  const result = bridge.collectHelpCalls(f.seams, {}, NOW);
  assert.equal(result.available, true);
  assert.equal(result.calls.length, 1);
  const row = result.calls[0];
  assert.match(row.callerName, /Caller Corp/);
  assert.equal(row.attackerName, "Owner Pilot");
  assert.equal(row.attackSystem.systemName, "Target");
  assert.equal(row.factionName, "Guristas Pirates");
  assert.deepEqual(row.wings.map(w => w.status), ["travelling", "landed", "fighting"]);
  assert.equal(row.wings[0].jumpsRemaining, 2);
  assert.equal(row.wings[0].etaMs, 90_000, "etaAtMs wins over the journey clock");
  assert.equal(row.wings[0].current.systemName, "Start");
  assert.equal(row.wings[0].destination.systemName, "Target");
  assert.equal(row.wings[0].reason, "attacked");
  assert.equal(new Set(f.lookedUp).size, f.lookedUp.length, "one lookup per referenced flight per GET");
  assert.equal(bridge.collectHelpCalls(f.seams, { all: true }, NOW).calls.length, 2);
});

test("failed wings remain visible after removal and ended calls explain why", () => {
  const f = fixture();
  f.call.state = "ending";
  f.call.endReason = "docked-30min";
  f.call.endedAtMs = NOW - 1000;
  f.call.failedWings.set("dead-wing", { flightID: "dead-wing", state: "failed", failReason: "dead", dest: { systemID: 3 } });
  const row = bridge.collectHelpCalls(f.seams, {}, NOW).calls[0];
  assert.equal(row.status, "ended");
  assert.match(row.endReasonText, /docked.*30 minutes/);
  assert.equal(row.wings.at(-1).status, "failed");
  assert.match(row.wings.at(-1).failReasonText, /destroyed/);
});

test("missing flights and unreadable routes show unknown, without inventing zero jumps or ETA", () => {
  const f = fixture();
  delete f.flights.landed;
  f.call.wings.get("travelling").etaAtMs = null;
  f.flights.travelling.missionJourney = { systemIDs: [8, 9], dueAtMs: null };
  const rows = bridge.collectHelpCalls(f.seams, {}, NOW).calls[0].wings;
  assert.equal(rows[0].jumpsRemaining, null);
  assert.equal(rows[0].etaMs, null);
  assert.equal(rows[1].status, "unknown");
});

test("journey fallback ETA and return/camp statuses follow the recorded wing", () => {
  const f = fixture();
  f.call.wings.get("travelling").etaAtMs = null;
  f.call.wings.get("landed").role = "gate-camp";
  f.call.wings.get("fighting").role = "returning";
  const rows = bridge.collectHelpCalls(f.seams, {}, NOW).calls[0].wings;
  assert.equal(rows[0].etaMs, 999_000);
  assert.equal(rows[1].status, "guarding gate");
  assert.equal(rows[2].status, "going home");
});

test("an unavailable call manager is reported as unavailable, not a quiet universe", () => {
  assert.equal(inspector.listHelpCalls(null, {}, NOW).available, false);
  const result = bridge.collectHelpCalls({ livingUniverse: { inspect: {} } }, {}, NOW);
  assert.equal(result.available, false);
  assert.deepEqual(result.calls, []);
});

test("retained ending calls are capped before copying/joining; live calls come first and omissions are explicit", () => {
  const f = fixture();
  let copies = 0, listReads = 0;
  const calls = Array.from({ length: 44 }, (_, index) => {
    const wings = new Map(Array.from({ length: 12 }, (_, n) => {
      const flightID = `current-${index}-${n}`;
      return [flightID, { flightID, state: "travelling" }];
    }));
    const failedWings = new Map(Array.from({ length: 12 }, (_, n) => {
      const flightID = `failed-${index}-${n}`;
      return [flightID, { flightID, state: "failed", failReason: "dead" }];
    }));
    return { ...f.call, id: "retained-" + index, state: index < 40 ? "ending" : "live", failedWings,
      get wings() { copies++; return wings; } };
  });
  const manager = { list: () => { listReads++; return calls; } };
  const snapshot = inspector.listHelpCalls(manager, {}, NOW);
  assert.equal(listReads, 1);
  assert.equal(snapshot.calls.length, 24);
  assert.deepEqual(snapshot.calls.slice(0, 4).map(row => row.id), ["retained-40", "retained-41", "retained-42", "retained-43"]);
  assert.equal(snapshot.callCount, 44);
  assert.equal(snapshot.omittedCalls, 20);
  assert.equal(copies, 24, "omitted records never copy any wing detail");
  assert.equal(snapshot.calls.reduce((n, row) => n + row.wings.length, 0), 576, "12 current plus 12 failed per selected call");
  copies = 0; listReads = 0;
  f.seams.livingUniverse.inspect.listHelpCalls = (options, now) => inspector.listHelpCalls(manager, options, now);
  const response = bridge.collectHelpCalls(f.seams, {}, NOW);
  assert.equal(response.omittedCalls, 20);
  assert.equal(copies, 24);
  assert.equal(listReads, 1);
  assert.equal(f.lookedUp.length, 577, "576 bounded wing lookups plus one repeated caller, shared within the GET");
});

test("a GET without an explicit clock uses the source getter's world time for ETA", () => {
  const f = fixture();
  f.seams.livingUniverse.inspect.listHelpCalls = (options, now) => {
    assert.equal(now, undefined, "the owning runtime supplies its canonical world clock");
    return inspector.listHelpCalls(f.manager, options, NOW);
  };
  const result = bridge.collectHelpCalls(f.seams);
  assert.equal(result.serverTime, NOW);
  assert.equal(result.calls[0].wings[0].etaMs, 90_000);
});
