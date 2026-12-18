"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const radio = require("../src/space/npc/ambientTraffic/hunterReportRelay");
const { collectHelpCalls } = require("../src/_secondary/luMonitor/server").__testing;
const NOW = 1_770_000_000_000;
const FACTION = 500010;

function fixture() {
  const reporter = { flightID: "reporter", family: "pirate", homeFactionID: FACTION,
    currentSystemID: 12, actorIDs: ["reporter"] };
  const state = { actors: { reporter: { actorID: "reporter", corporationID: 10, role: "highsec_pirate" } },
    flights: { reporter } };
  const relay = radio.createHunterReportRelay({ factionOf: (_s, f) => f.homeFactionID,
    decisionClock: () => NOW, permits: () => true, rawStanding: () => 0,
    character: () => null, observer: () => ({}) });
  const report = characterID => ({ source: "sighting", observerID: 1, observerFlightID: "reporter",
    observerCorporationID: 10, targetID: characterID + 10_000, targetCharacterID: characterID,
    typeID: 603, systemID: 12, observedAtMs: NOW, expiresAtMs: NOW + 60_000 });
  reporter.huntReport = report(901);
  let writes = 0;
  relay(state, NOW, () => writes++);
  const addHunt = (id = "leader", extra = {}) => {
    const flight = state.flights[id] = { flightID: id, homeFactionID: FACTION, currentSystemID: 11,
      pirateHunt: { id: "hunt:" + id, phase: "stalking", report: report(901), supportIDs: ["combat", "scout"],
        scoutTargets: { scout: report(902) }, startedAtMs: NOW - 10_000, changedAtMs: NOW,
        untilMs: NOW + 300_000, ...extra },
      missionJourney: { systemIDs: [11, 12], dueAtMs: NOW + 45_000, destination: { systemID: 12 } } };
    return flight;
  };
  return { state, relay, report, addHunt, writes: () => writes };
}

test("combined sighting/hunt read uses one provider pass and leaves the six-field API unchanged", () => {
  const f = fixture();
  f.addHunt();
  for (let n = 0; n < 1500; n++) f.state.flights["unrelated-" + n] = { flightID: "unrelated-" + n };
  const before = structuredClone(f.state);
  const oldRows = f.relay.readFactionSightings(NOW);
  let passes = 0;
  f.state.flights = new Proxy(f.state.flights, { ownKeys(target) { passes++; return Reflect.ownKeys(target); } });
  const writesBefore = f.writes();
  const snapshot = f.relay.readFactionHelpActivity(NOW);
  assert.equal(passes, 1, "one existing provider pass, no second hunt/territory walk");
  assert.deepEqual(snapshot.sightings, oldRows);
  assert.deepEqual(Object.keys(snapshot.sightings[0]).sort(),
    ["factionID", "characterID", "systemID", "sightedAtMs", "reporterFlightID", "huntStarted"].sort());
  assert.equal(snapshot.sightings[0].huntStarted, true);
  assert.deepEqual(snapshot.hunts[0].members.map(m => [m.flightID, m.target.characterID]),
    [["leader", 901], ["combat", 901], ["scout", 902]]);
  snapshot.hunts[0].members[2].target.characterID = 999;
  snapshot.hunts[0].members.push({ flightID: "invented" });
  assert.deepEqual({ ...f.state, flights: { ...f.state.flights } }, before);
  assert.equal(f.writes(), writesBefore, "a GET starts/retargets/writes nothing");
});

test("unanswered sighting invents no response; expired sighting does not hide a live hunt", () => {
  const f = fixture();
  assert.deepEqual(f.relay.readFactionHelpActivity(NOW).hunts, []);
  assert.equal(f.relay.readFactionHelpActivity(NOW).sightings[0].huntStarted, false);
  f.addHunt();
  const snapshot = f.relay.readFactionHelpActivity(NOW + 60_001);
  assert.deepEqual(snapshot.sightings, []);
  assert.equal(snapshot.hunts.length, 1);
  assert.equal(snapshot.hunts[0].phase, "stalking");
});

test("returning and historical hunts are excluded from current sighting responses", () => {
  const f = fixture();
  const leader = f.addHunt("going-home", { phase: "returning" });
  f.state.flights.ended = { flightID: "ended", lastPirateHunt: { ...leader.pirateHunt, phase: "committed" } };
  const snapshot = f.relay.readFactionHelpActivity(NOW);
  assert.equal(snapshot.hunts.length, 0);
  assert.equal(snapshot.sightings[0].huntStarted, false);
});

test("snapshot caps 32 hunts and 11 unique members, preserving normal scouts and declaring omitted rows", () => {
  const f = fixture();
  for (let n = 0; n < 33; n++) f.addHunt("leader-" + n, {
    supportIDs: ["leader-" + n, ...Array.from({ length: n ? 10 : 12 }, (_, i) => "member-" + i)],
  });
  const snapshot = f.relay.readFactionHelpActivity(NOW);
  assert.equal(snapshot.hunts.length, 32);
  assert.equal(snapshot.huntCount, 33);
  assert.equal(snapshot.omittedHunts, 1);
  const first = snapshot.hunts[0];
  assert.equal(first.members.length, 11);
  assert.equal(first.members[0].flightID, "leader-0");
  assert.equal(first.memberCount, 13);
  assert.equal(first.omittedMembers, 2);
  assert.equal(snapshot.hunts[1].members.length, 11, "leader plus six fighters and four extra scouts fit");
  assert.equal(snapshot.hunts[1].omittedMembers, 0);
  assert.equal(snapshot.hunts.reduce((n, h) => n + h.members.length, 0), 352);
});

test("bridge resolves actual members, preserves each target, and filters NPC members without relabelling scouts", () => {
  const f = fixture();
  const leader = f.addHunt();
  leader.pirateHunt.report = { targetID: "virtual:npc", targetActorID: "npc", targetCharacterID: 0, systemID: 12 };
  f.state.flights.combat = { flightID: "combat", currentSystemID: 12 };
  f.state.flights.scout = { flightID: "scout", currentSystemID: 11, missionJourney: leader.missionJourney };
  let reads = 0;
  const lookedUp = [];
  const seams = {
    hunterReports: { readFactionHelpActivity: now => { reads++; return f.relay.readFactionHelpActivity(now); } },
    livingUniverse: { inspect: { listHelpCalls: () => ({ available: true, calls: [] }),
      getFlightByID: id => { lookedUp.push(id); return f.state.flights[id]; },
      listFlights: () => { throw new Error("no Monitor population walk"); },
      listTerritorialActivity: () => { throw new Error("no Territory shortcut"); },
    } },
    sessionRegistry: { getSessions: () => [{ characterID: 901, characterName: "Player A" }, { characterID: 902, characterName: "Player B" }] },
    worldData: { getSolarSystemByID: id => ({ solarSystemName: "System " + id }) },
  };
  const player = collectHelpCalls(seams, {}, NOW);
  assert.equal(reads, 1);
  assert.equal(player.hunts.length, 1);
  assert.deepEqual(player.hunts[0].wings.map(w => [w.flightID, w.targetCharacterID, w.targetName]), [["scout", 902, "Player B"]]);
  assert.equal(player.hunts[0].wings[0].reason, "sighted (hunt)");
  assert.equal(player.hunts[0].wings[0].phase, "stalking");
  assert.equal(player.hunts[0].wings[0].jumpsRemaining, 1);
  assert.equal(player.hunts[0].wings[0].etaMs, 45_000);
  assert.equal(player.sightings[0].characterName, "Player A");
  assert.equal(player.sightings[0].reporterFlightID, "reporter");
  assert.equal(new Set(lookedUp).size, lookedUp.length);
  const all = collectHelpCalls(seams, { all: true }, NOW);
  assert.deepEqual(all.hunts[0].wings.map(w => [w.flightID, w.targetCharacterID]), [["leader", 0], ["combat", 0], ["scout", 902]]);
});

test("a player-B sighting reports its real extra-scout response without changing the primary-only legacy boolean", () => {
  const f = fixture();
  const leader = f.addHunt();
  f.state.flights.reporter.huntReport = f.report(902);
  f.relay(f.state, NOW + 10_000, () => {});
  const seams = { hunterReports: f.relay, livingUniverse: { inspect: {
    listHelpCalls: () => ({ available: true, calls: [] }), getFlightByID: id => f.state.flights[id],
  } } };
  const legacy = f.relay.readFactionSightings(NOW + 10_000).find(row => row.characterID === 902);
  assert.equal(legacy.huntStarted, false, "compatibility API still describes the primary target A");
  const row = collectHelpCalls(seams, {}, NOW + 10_000).sightings.find(s => s.characterID === 902);
  assert.equal(row.huntStarted, false, "the bridge does not rewrite the legacy field");
  assert.equal(row.responseActive, true, "B has an actual extra scout in the bounded snapshot");
  leader.homeFactionID = 500019;
  assert.equal(collectHelpCalls(seams, {}, NOW + 10_000).sightings.find(s => s.characterID === 902).responseActive, false,
    "another faction's member is not a response to this faction's sighting");
  leader.homeFactionID = FACTION;
  leader.pirateHunt.scoutTargets.scout.systemID = 13;
  assert.equal(collectHelpCalls(seams, {}, NOW + 10_000).sightings.find(s => s.characterID === 902).responseActive, false,
    "a response to a different system is not relabelled to this sighting");
});
