"use strict";
// Owner answer 30 Oct 2026 (HOLD, LEAVE IF HOPELESS) on real hunt hulls (combat-w1): an active hunt's scout shot by a stronger
// prey holds only while its staged backup is coming; with no backup staged it takes the normal C1 check and leaves.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const { stageHunt, atStage } = require("./helpers/npcHuntScenarios");

function capture(t) {
  const lines = [];
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();   // both scenarios call their flight "scout"
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  return lines;
}
function shootScout(scenario, at) {
  const combatPilots = require("../src/modApi").livingUniverseRuntime.getDefaultLivingUniverseRuntime({ create: false }).combatPilots;
  // The earlier hit of the scenario (before any hunt existed) left a verdict for this grid; judge the shot afresh.
  const controller = require("../src/space/npc/npcRegistry").getControllerByEntityID(scenario.scout.itemID);
  combatPilots.dropGrid(Number(controller.systemID));
  controller.lastAggressorID = 0; controller.lastAggressedAtMs = 0; controller.lastAggressorOwnerID = 0;
  require("../src/space/npc/npcThreatMemory").clear(controller);
  return require("../src/space/npc/npcService").noteNpcIncomingAggression(scenario.scout, scenario.prey, at);
}

test("hunt scout shot by a stronger prey before any backup is staged leaves (reason=hunt-no-backup)", { skip }, (t) => {
  const s = atStage(t, stageHunt, "staging");
  assert.equal(s.flights[0].pirateHunt.phase, "stalking");
  assert.deepEqual(s.flights[0].pirateHunt.supportIDs, [], "no backup staged yet");
  const lines = capture(t);
  assert.equal(shootScout(s, s.now + 500).success, true);
  const mine = lines.filter(l => l.includes("[LivingPilot]") && l.includes(`flight=${s.flights[0].flightID}`));
  assert.ok(mine.some(l => l.includes("->leave") && l.includes("reason=hunt-no-backup")), `leave verdict logged:\n${mine.join("\n")}`);
  assert.ok(!mine.some(l => l.includes("reason=hunt-exempt")), "not exempt without backup");
});

test("the same scout with its backup staged and still coming holds (reason=hunt-exempt): no leave", { skip }, (t) => {
  const s = atStage(t, stageHunt, "support-arrival");
  const backup = s.flights[1];
  assert.deepEqual(s.flights[0].pirateHunt.supportIDs, ["backup"], "backup staged");
  assert.equal(backup.missionJourney.kind, "pirate_hunt_support");
  // Real wings fly the journey on paper (no ships outside a player's system): the staged wing is still at home, not here yet.
  Object.assign(backup, { materialized: false, currentSystemID: s.flights[2].currentSystemID });
  const lines = capture(t);
  assert.equal(shootScout(s, s.now + 16500).success, true);
  const mine = lines.filter(l => l.includes("[LivingPilot]") && l.includes(`flight=${s.flights[0].flightID}`));
  assert.ok(mine.some(l => l.includes("reason=hunt-exempt")), `hunt-exempt logged:\n${mine.join("\n")}`);
  assert.ok(!mine.some(l => l.includes("->leave") || l.includes("hunt-no-backup")), "no leave while the backup is coming");
  s.hunts.tick({ runtime: s.space, nowMs: s.now + 18000, pass: s.pass });
  assert.notEqual(s.flights[0].pirateHunt.phase, "returning", "the hunt goes on while its backup is coming");
  assert.notEqual(s.flights[0].pirateHunt.reason, "hopeless-no-backup");
  assert.equal(s.scout.npcEngagementPosture, "predator", "the scout holds its point");
  // The wing is destroyed on its way: the next shot is judged like any gang's.
  backup.phase = "destroyed";
  assert.equal(shootScout(s, s.now + 17000).success, true);
  assert.ok(lines.some(l => l.includes("[LivingPilot]") && l.includes("->leave") && l.includes("reason=hunt-no-backup")), "leaves once nothing is coming");
});

// 'Leave if hopeless' must be physically true: the hunt ends through its coordinator, the scout stops predating (guns and point
// off) and goes home on the existing return journey - off the grid, docked - within the normal return timing.
test("hunt scout shot with no backup: the hunt is ended (hopeless-no-backup) and the scout leaves the grid", { skip }, (t) => {
  const s = atStage(t, stageHunt, "staging");
  const scoutFlight = s.flights[0], scoutHull = s.scout;
  assert.ok(scoutFlight.pirateHunt && ["stalking", "committed"].includes(scoutFlight.pirateHunt.phase));
  assert.equal(shootScout(s, s.now + 500).success, true);
  assert.notEqual(scoutFlight.pirateHunt.phase, "returning", "the end is served by the next hunt tick, not inside the hit");
  s.hunts.tick({ runtime: s.space, nowMs: s.now + 3000, pass: s.pass });
  assert.equal(scoutFlight.pirateHunt.phase, "returning");
  assert.equal(scoutFlight.pirateHunt.reason, "hopeless-no-backup");
  assert.equal(scoutFlight.missionJourney.pending.returning, true, "its way home is the hunt's existing return journey");
  const controller = require("../src/space/npc/npcRegistry").getControllerByEntityID(scoutHull.itemID);
  assert.equal(controller.behaviorOverrides.autoActivateWeapons, false, "guns off");
  assert.equal(scoutHull.npcEngagementPosture, "bystander", "no longer a predator");
  assert.equal([...(scoutHull.activeModuleEffects?.values() || [])].length, 0, "no weapon or point cycling");
  let gone = null;
  for (let i = 1; i <= 60 && gone === null; i += 1) {
    const at = s.now + 3000 + i * 2000;
    s.runtime.journeys.tick(s.space, scoutFlight, at);
    s.hunts.tick({ runtime: s.space, nowMs: at, pass: s.pass });
    if (!s.scene.getEntityByID(scoutHull.itemID)) gone = i * 2;
  }
  assert.notEqual(gone, null, "the scout is off the grid within two minutes of the end");
  assert.equal(scoutFlight.materialized, false);
});

test("a hunt that gained backup between the leave verdict and the hunt tick is NOT ended", { skip }, (t) => {
  const s = atStage(t, stageHunt, "staging");
  const hunt = s.flights[0].pirateHunt;
  assert.deepEqual(hunt.supportIDs, []);
  assert.equal(shootScout(s, s.now + 500).success, true);       // leave verdict, end requested
  // Backup is staged before the next hunt tick serves the request (still on paper in its home system).
  const backup = s.flights[1];
  Object.assign(backup, { materialized: false, currentSystemID: s.flights[2].currentSystemID, huntLeaderID: s.flights[0].flightID });
  backup.missionJourney = { ...(backup.missionJourney || {}), ownerID: hunt.id, kind: "pirate_hunt_support", status: "outbound",
    destination: { systemID: s.flights[0].currentSystemID, anchorID: 1 }, home: { systemID: s.flights[2].currentSystemID } };
  hunt.supportIDs.push(backup.flightID);
  s.hunts.tick({ runtime: s.space, nowMs: s.now + 3000, pass: s.pass });
  assert.notEqual(s.flights[0].pirateHunt.phase, "returning", "the request was dropped: backup is coming");
  assert.notEqual(s.flights[0].pirateHunt.reason, "hopeless-no-backup");
});

// combat-w4 item 4c: a hopeless scout starts leaving AT ONCE (align/warp off, then the existing return journey and dock) instead of
// sitting out the return journey's normal dwell on the grid.
test("hopeless hunt scout is off the grid within 15 s of the end (no dwell on the grid)", { skip }, (t) => {
  const s = atStage(t, stageHunt, "staging");
  const scoutFlight = s.flights[0], scoutHull = s.scout;
  assert.equal(shootScout(s, s.now + 500).success, true);
  s.hunts.tick({ runtime: s.space, nowMs: s.now + 3000, pass: s.pass });
  assert.equal(scoutFlight.pirateHunt.phase, "returning");
  const t0 = s.now + 3000;
  let gone = null;
  for (let i = 1; i <= 30 && gone === null; i += 1) {
    const at = t0 + i * 1000;
    s.runtime.journeys.tick(s.space, scoutFlight, at);
    s.hunts.tick({ runtime: s.space, nowMs: at, pass: s.pass });
    if (!s.scene.getEntityByID(scoutHull.itemID)) gone = i;
  }
  assert.notEqual(gone, null, "the scout leaves the grid");
  assert.ok(gone <= 15, `off the grid after ${gone} s of sim time (<= 15 s)`);
});

// combat-w4 4c, W1 rule (TQ): a hopeless scout is free to go only when it is not scrammed. A warp scrambler on it = it stays and fights;
// a disruptor alone (it can still burn) = it leaves.
function scrambleScout(t, scout, status) {
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  const real = hostile.getEntityWarpScrambleStatus;
  t.mock.method(hostile, "getEntityWarpScrambleStatus", entity => (entity === scout ? status : real(entity)));
  t.mock.method(hostile, "isEntityWarpScrambled", entity => (entity === scout ? status > 0 : real(entity) > 0));
}
test("a SCRAMMED hopeless scout stays on the grid and fights (no hunt end, guns and point kept)", { skip }, (t) => {
  const s = atStage(t, stageHunt, "staging");
  const scoutFlight = s.flights[0], scoutHull = s.scout;
  scrambleScout(t, scoutHull, 2);
  assert.equal(shootScout(s, s.now + 500).success, true);
  s.hunts.tick({ runtime: s.space, nowMs: s.now + 3000, pass: s.pass });
  assert.notEqual(scoutFlight.pirateHunt?.phase, "returning", "the hunt is not ended");
  assert.equal(scoutHull.npcEngagementPosture, "predator", "still a predator");
  const controller = require("../src/space/npc/npcRegistry").getControllerByEntityID(scoutHull.itemID);
  assert.equal(controller.behaviorOverrides.autoActivateWeapons, true, "guns on");
  for (let i = 1; i <= 40; i += 1) {
    const at = s.now + 3000 + i * 1000;
    s.runtime.journeys.tick(s.space, scoutFlight, at);
    s.hunts.tick({ runtime: s.space, nowMs: at, pass: s.pass });
  }
  assert.ok(s.scene.getEntityByID(scoutHull.itemID), "still on the grid after 40 s");
});

test("a scout held by a DISRUPTOR only (status 1) still leaves: it can burn away", { skip }, (t) => {
  const s = atStage(t, stageHunt, "staging");
  const scoutFlight = s.flights[0], scoutHull = s.scout;
  scrambleScout(t, scoutHull, 1);
  assert.equal(shootScout(s, s.now + 500).success, true);
  s.hunts.tick({ runtime: s.space, nowMs: s.now + 3000, pass: s.pass });
  assert.equal(scoutFlight.pirateHunt.phase, "returning");
});

test("a scout scrammed AFTER the hunt ended is not pushed off the grid by the pin bypass", { skip }, (t) => {
  const s = atStage(t, stageHunt, "staging");
  const scoutFlight = s.flights[0], scoutHull = s.scout;
  assert.equal(shootScout(s, s.now + 500).success, true);
  s.hunts.tick({ runtime: s.space, nowMs: s.now + 3000, pass: s.pass });
  assert.equal(scoutFlight.pirateHunt.phase, "returning");
  scrambleScout(t, scoutHull, 2);
  for (let i = 1; i <= 20; i += 1) {
    const at = s.now + 3000 + i * 1000;
    s.runtime.journeys.tick(s.space, scoutFlight, at);
    s.hunts.tick({ runtime: s.space, nowMs: at, pass: s.pass });
  }
  assert.ok(s.scene.getEntityByID(scoutHull.itemID), "held on the grid while scrammed");
});
