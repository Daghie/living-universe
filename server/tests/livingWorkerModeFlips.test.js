"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createModeFlipObserver } = require("../src/_secondary/livingWorkerMovement/modeFlips");
function fixture(family = "miner") {
  const lines = [], observer = createModeFlipObserver({ log: line => { if (String(line).startsWith("[LivingMinerFlip]")) lines.push(line); } });
  const hull = { itemID: 42, livingUniverseFlightID: "wing42", mode: "STOP", c1Leaving: true, flightTravelUntilMs: 90000 };
  const flight = { family, phase: "mission_waiting", missionJourney: { stage: "waiting" } };
  observer.bind(hull, flight);
  const write = (mode, now, sender) => { observer.write(hull, mode, now, sender); hull.mode = mode; };
  return { lines, observer, hull, flight, write };
}
function storm(f, start = 1000) {
  f.write("GOTO", start, "mining-approach"); f.write("STOP", start + 1000, "returnHome");
  f.write("FOLLOW", start + 2000, "combat.followBall");
}
test("storm emits exactly one line with movement senders and live context", () => {
  const f = fixture(); storm(f); assert.equal(f.lines.length, 1);
  assert.match(f.lines[0], /^\[LivingMinerFlip\] ship=42 flight=wing42 phase=mission_waiting journey=waiting lease=travel c1=leave /);
  assert.match(f.lines[0], /modes=GOTO@1000,STOP@2000,FOLLOW@3000/);
  assert.match(f.lines[0], /senders=mining-approach,returnHome,combat.followBall/);
});
test("normal approach then stop, same mode, and slow changes produce no line", () => {
  const f = fixture(); f.write("GOTO", 1000, "approach"); f.write("GOTO", 1500, "approach");
  f.write("STOP", 2000, "stop"); f.write("FOLLOW", 23001, "follow"); assert.deepEqual(f.lines, []);
});
test("one line per hull per ten minutes; another hull has its own budget", () => {
  const f = fixture(); storm(f); storm(f, 10000); assert.equal(f.lines.length, 1);
  storm(f, 603000); assert.equal(f.lines.length, 2);
  const other = { ...f.hull, itemID: 43, mode: "STOP" }; f.observer.bind(other, f.flight);
  for (const [i, mode] of ["GOTO", "STOP", "FOLLOW"].entries()) {
    f.observer.write(other, mode, 610000 + i * 1000, "other"); other.mode = mode;
  }
  assert.equal(f.lines.length, 3);
});
test("only bound LU workers are observed, without adding saved fields", () => {
  for (const family of ["miner", "hauler", "salvage"]) {
    const f = fixture(family), before = Object.keys(f.hull); storm(f); assert.equal(f.lines.length, 1, family);
    assert.deepEqual(Object.keys(f.hull), before);
  }
  const f = fixture("pirate"); storm(f); assert.deepEqual(f.lines, []);
  const bare = { itemID: 8, mode: "STOP" };
  for (const mode of ["GOTO", "STOP", "FOLLOW"]) { f.observer.write(bare, mode, 10, "test"); bare.mode = mode; }
  assert.deepEqual(f.lines, []);
});

test("queued applied commands retain senders; enqueueing alone does not count", t => {
  const observer = require("../src/_secondary/livingWorkerMovement/modeFlips");
  const lines = [];
  t.mock.method(require("../src/utils/logger"), "info", line => { if (String(line).startsWith("[LivingMinerFlip]")) lines.push(line); });
  const { hull, flight } = fixture();
  Object.assign(hull, { position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, speedFraction: 1 });
  observer.bind(hull, flight);
  const noop = () => {}, clone = value => ({ ...value });
  const deps = { cloneVector: clone, normalizeVector: clone,
    subtractVectors: (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }),
    clearTrackingState: noop, persistShipEntity: noop, armMovementTrace: noop,
    logMovementDebug: noop, summarizeVector: clone, roundNumber: n => n,
    magnitude: () => 0, toFiniteNumber: (v, fallback = 0) => Number.isFinite(Number(v)) ? Number(v) : fallback };
  const sub = require("../src/space/destiny/commands/subwarpCommands").createMovementSubwarpCommands(deps);
  const stop = require("../src/space/destiny/commands/stopSpeedCommands").createMovementStopSpeedCommands(deps);
  let now = 1000, applying = false;
  const queue = [], runtime = { getCurrentSimTimeMs: () => now, queueBubbleHistory: noop,
    queueMovementChange(_entity, _label, apply) { if (applying) return false; queue.push(apply); return true; } };
  const go = () => sub.gotoPointEntity(runtime, hull, { x: 100, y: 0, z: 0 },
    { commandSource: "mining-approach", broadcast: false });
  const halt = () => stop.stopShipEntity(runtime, hull, { commandSource: "returnHome" });
  for (const command of [go, halt, go]) {
    command(); assert.equal(lines.length, 0, "not applied yet");
  }
  assert.equal(hull.mode, "STOP");
  applying = true;
  for (const apply of queue) { apply(); now += 1000; }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /senders=mining-approach,returnHome,mining-approach/);
});

test("simulation warp and GOTO internal resets do not create phantom STOP changes", t => {
  const observer = require("../src/_secondary/livingWorkerMovement/modeFlips"), lines = [];
  t.mock.method(require("../src/utils/logger"), "info", line => { if (String(line).startsWith("[LivingMinerFlip]")) lines.push(line); });
  let now = 1000; t.mock.method(Date, "now", () => now);
  const { hull, flight } = fixture();
  Object.assign(hull, { position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 } });
  observer.bind(hull, flight, { getCurrentSimTimeMs: () => now });
  const evolve = require("../src/space/destiny/simulation/evolve");
  evolve.gotoDirection(hull, { x: 1, y: 0, z: 0 });
  now += 1000;
  evolve.warpTo(hull, { x: 1e12, y: 0, z: 0 }, { commandSource: "flight-escape", nowMs: now });
  assert.equal(lines.length, 0, "GOTO and WARP are only two changes");
  now += 1000; evolve.stopBall(hull);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /modes=GOTO@1000,WARP@2000,STOP@3000/);
  assert.match(lines[0], /senders=evolve.gotoDirection,flight-escape,evolve.stop/);
});

test("ring retains only the latest four changes and log failures do not affect movement", () => {
  const f = fixture(); storm(f);
  for (let i = 0; i < 50; i++) f.write(i % 2 ? "STOP" : "GOTO", 10000 + i * 1000, `old${i}`);
  storm(f, 603000);
  assert.equal(f.lines.length, 2);
  assert.match(f.lines[1], /senders=old49,mining-approach,returnHome,combat.followBall$/);
  const observer = createModeFlipObserver({ log() { throw Error("sink unavailable"); } });
  const hull = { itemID: 1, livingUniverseFlightID: "f", mode: "STOP" };
  observer.bind(hull, { family: "miner" });
  assert.doesNotThrow(() => {
    for (const mode of ["GOTO", "STOP", "FOLLOW"]) { observer.write(hull, mode, 1, "test"); hull.mode = mode; }
  });
  assert.equal(hull.mode, "FOLLOW");
});

test("command reason accompanies sender when available", () => {
  const { senderOf } = require("../src/_secondary/livingWorkerMovement/modeFlips");
  assert.equal(senderOf({ commandSource: "mining", reason: "outside-range" }, "unknown"), "mining:outside-range");
  assert.equal(senderOf({ warpSender: "flight-escape" }, "warp"), "flight-escape");
  assert.equal(senderOf(undefined, "stop"), "stop");
});

test("mixed simulation/command storm uses one scene clock far from wall time", t => {
  const observer = require("../src/_secondary/livingWorkerMovement/modeFlips"), lines = [];
  t.mock.method(require("../src/utils/logger"), "info", line => { if (String(line).startsWith("[LivingMinerFlip]")) lines.push(line); });
  t.mock.method(Date, "now", () => 1000);
  let now = 1800000000000;
  const { hull, flight } = fixture();
  Object.assign(hull, { position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, speedFraction: 1 });
  const runtime = { getCurrentSimTimeMs: () => now, queueBubbleHistory() {} };
  observer.bind(hull, flight, runtime);
  const noop = () => {}, clone = value => ({ ...value });
  const deps = { cloneVector: clone, normalizeVector: clone, clearTrackingState: noop,
    persistShipEntity: noop, armMovementTrace: noop, logMovementDebug: noop, magnitude: () => 0,
    summarizeVector: clone, subtractVectors: (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }),
    toFiniteNumber: (v, fallback = 0) => Number.isFinite(Number(v)) ? Number(v) : fallback };
  const stop = require("../src/space/destiny/commands/stopSpeedCommands").createMovementStopSpeedCommands(deps);
  const sub = require("../src/space/destiny/commands/subwarpCommands").createMovementSubwarpCommands(deps);
  require("../src/space/destiny/simulation/evolve").gotoDirection(hull, { x: 1, y: 0, z: 0 });
  now += 5000; stop.stopShipEntity(runtime, hull, { commandSource: "returnHome" });
  now += 5000; sub.gotoPointEntity(runtime, hull, { x: 100, y: 0, z: 0 }, { commandSource: "mining-approach", broadcast: false });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /modes=GOTO@1800000000000,STOP@1800000005000,GOTO@1800000010000/);
});

test("invalid or missing scene time never falls back to wall clock", t => {
  const f = fixture(); t.mock.method(Date, "now", () => 1000);
  for (const mode of ["GOTO", "STOP", "FOLLOW"]) f.write(mode, undefined, "missing-clock");
  assert.deepEqual(f.lines, []);
});

test("LU combat port carries sender and reason without changing movement arguments", () => {
  const { getNpcCombatPort } = require("../src/space/npc/npcScenePort");
  const calls = [], scene = {};
  for (const name of ["gotoPoint", "gotoDirection", "followBall", "orbit", "stop"]) {
    scene[name] = (session, ...args) => { calls.push({ name, session, args }); return true; };
  }
  const hull = { itemID: 1, livingUniverseFlightID: "f" }, port = getNpcCombatPort(scene);
  const point = { x: 1, y: 2, z: 3 };
  assert.equal(port.gotoPoint(hull, point), true);
  port.gotoDirection(hull, point, { commandSource: "returnHome", reason: "leash" });
  port.followBall(hull, 2, 500); port.orbit(hull, 2, 1000);
  port.stop(hull, { commandSource: "returnHome", reason: "idle" });
  assert.equal(calls[0].args[0], point);
  assert.deepEqual(calls.slice(0, 4).map(c => c.args.at(-1).commandSource),
    ["combat.gotoPoint", "returnHome", "combat.followBall", "combat.orbit"]);
  assert.equal(calls[1].args[1].reason, "leash");
  assert.equal(calls[4].session.luMovementSender, "returnHome:idle");
});

test("flight transfer preserves the physical hull's ring and ten-minute log budget", () => {
  const f = fixture(); storm(f);
  const next = { ...f.flight, phase: "mission_holding", missionJourney: { stage: "holding" } };
  f.observer.bind(f.hull, next);
  f.hull.livingUniverseFlightID = "new-wing";
  storm(f, 10000);
  assert.equal(f.lines.length, 1, "transferring the same physical hull must not reset its rate limit");
  storm(f, 603000);
  assert.equal(f.lines.length, 2);
  assert.match(f.lines[1], /flight=new-wing phase=mission_holding journey=holding/);
});
