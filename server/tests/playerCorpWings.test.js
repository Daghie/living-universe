"use strict";

require("./helpers/testEnv")();

// LANE D2 (item 87) - corp wings (design CORP-PRESENCE-DESIGN-20261207.md r3
// section 8a; owner ruled A3 IN 17:33, nothing cut).
//
// The tests drive playerCorpWings.js through the REAL frozen foundation
// (work/87-lane-a 6b133e1a9, createCorpFlights): only the store rows and the
// travel factory are fakes. The travel stub throws, so any wing path that
// touched a journey would fail the row (wings form/dissolve around flights,
// they never fly one).
//
// RED-on-dev: this file fails on c5c8a9344 because the module does not exist
// there (collected 0 rows is never a pass, rule F2). On head every row below is
// shown RED when its behaviour is reverted (drive1 lu/test-tmp/go1q87c-lane-d2
// bites.py; digest in the same folder):
//   W1 formation (one multi-actor flight, storage on the lead row, 1 mover)
//   W2 role/center matching and the 4-ship split
//   W3 dissolve clears every pointer; a replay is a no-op
//   W4 an op draft breaks the wing; the rest re-form under the same lead
//   W5 a drafted lead: survivors re-form on a fresh lead, old lead goes solo
//   W6 a lost hull never strands the wing (re-form >= 2, solo at 1)
//   W7 output is logged once per wing key and never booked twice
//   W8 the playerCorpFlightsEnabled switch gates formation; cleanup still runs
//   W9 after a restart the wing is rebuilt from the saved rows, not re-formed
//   W10 BC4 shape: members[] tripKey/killed, pointers on member rows, wingLosses
//   W11 a member never flies in two wings

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createCorpFlights } = require(path.join(
  __dirname, "..", "src", "space", "npc", "ambientTraffic", "corp", "corpFlights"));
const {
  createCorpWings, planWings, canFlyTogether, MAX_WING_SIZE,
} = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpWings"));

const CENTER_A = 30000142;
const CENTER_B = 30000144;
const ROLE = "miner";

function broadcast(value) { return value == null ? null : JSON.parse(JSON.stringify(value)); }

function harness({ enabled = true } = {}) {
  let nowMs = 1_000_000;
  let on = enabled;
  let travelBuilds = 0;
  const rows = new Map();
  const logs = [];

  const readRow = (characterID) => rows.get(Number(characterID)) || null;
  const saveRow = (row) => {
    rows.set(Number(row.characterID), broadcast(row));
    return { success: true };
  };
  const getMember = (characterID) => {
    const row = readRow(characterID);
    return row ? { characterID: Number(characterID), careerRole: row.careerRole, corporationID: row.corporationID } : null;
  };
  // A wing never flies: any journey call is a bug, so the stub throws (counted).
  const createTravel = () => {
    travelBuilds += 1;
    const fail = (name) => () => { throw new Error(`wings must not use journeys.${name}`); };
    return { journeys: { assign: fail("assign"), divert: fail("divert"), returnHome: fail("returnHome"), tick: fail("tick") } };
  };

  const engine = createCorpFlights({
    readRow, saveRow, getMember, createTravel,
    ownerPorts: {},
    identity: {},
    now: () => nowMs,
    log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
  });

  const wings = createCorpWings({
    engine, readRow, saveRow,
    isEnabled: () => on,
    now: () => nowMs,
    log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
  });

  const addMember = (characterID, role = ROLE, centerID = CENTER_A, extra = {}) => {
    rows.set(characterID, {
      characterID,
      serial: (characterID % 7) + 1,
      careerRole: role,
      corporationID: 98000001,
      homeStationID: centerID,
      homeSystemID: 30000142,
      settledThroughMs: 0,
      flight: { role },
      ...extra,
    });
    return rows.get(characterID);
  };

  return {
    rows, logs, engine, wings, addMember,
    travelBuilds: () => travelBuilds,
    setEnabled: (value) => { on = value; },
    advance: (ms) => { nowMs += ms; return nowMs; },
  };
}

function crew(h, ids, role = ROLE, centerID = CENTER_A) {
  return ids.map((characterID) => {
    const row = h.rows.get(characterID) || h.addMember(characterID, role, centerID);
    return { characterID, role, centerID, serial: row.serial };
  });
}

test("W1 formation: four same role+center members fly ONE multi-actor flight stored on the lead row", () => {
  const h = harness();
  crew(h, [104, 101, 103, 102]);
  const formed = h.wings.planAndForm(crew(h, [104, 101, 103, 102]));
  assert.equal(formed.success, true, JSON.stringify(formed.errors));
  assert.equal(formed.formed.length, 1);
  const wing = formed.formed[0].wing;
  assert.equal(wing.wingID, "corp_wing:101", "the wing id is the foundation's lead-row id");
  assert.equal(wing.members.length, 4);
  assert.deepEqual(wing.members.map((member) => member.characterID), [101, 102, 103, 104]);
  assert.equal(wing.leaderID, 101);
  assert.equal(wing.role, ROLE);
  assert.equal(wing.centerID, CENTER_A);
  // Storage owner = the lead's sim row (foundation snapshot), one mover for all.
  const leadFlight = h.rows.get(101).flight;
  assert.equal(leadFlight.flightID, "corp_wing:101");
  assert.equal(leadFlight.leadCharacterID, 101);
  assert.equal(leadFlight.wing, true);
  assert.equal(leadFlight.members.length, 4);
  // Every member row carries the foundation's pointer, never the wing record.
  for (const id of [101, 102, 103, 104]) {
    if (id === 101) {
      assert.equal(h.rows.get(id).flight.leadCharacterID, 101, "the lead row owns the flight");
    } else {
      assert.equal(h.rows.get(id).flight.wingLeadID, 101);
      assert.equal(h.rows.get(id).flight.flightID, "corp_wing:101");
      assert.equal(h.rows.get(id).flight.members, undefined);
    }
  }
  assert.equal(h.engine.list().length, 1, "one flight row/journey for four pilots");
  assert.equal(h.engine.get(101).members.length, 4);
  assert.equal(h.engine._testing.byMember.size, 4);
  assert.equal(h.travelBuilds(), 0, "forming a wing never touches the journey engine");
  assert.ok(h.logs.some((line) => line.startsWith("[PlayerCorpWings] form corp_wing:101")), h.logs.join("\n"));
});

test("W2 role/center matching: no cross-role or cross-center wing; five split 4+1", () => {
  const h = harness();
  for (const id of [201, 202, 203, 204, 205, 206, 207]) h.addMember(id, ROLE, CENTER_A);
  const candidates = [
    ...crew(h, [201, 202, 203, 204, 205], ROLE, CENTER_A),
    ...crew(h, [206], ROLE, CENTER_B),
    ...crew(h, [207], "combat", CENTER_A),
  ];
  const planned = planWings(candidates);
  assert.equal(planned.wings.length, 1);
  assert.equal(planned.wings[0].members.length, MAX_WING_SIZE);
  assert.deepEqual(planned.singles.map((member) => member.characterID).sort((a, b) => a - b), [205, 206, 207]);
  assert.equal(canFlyTogether(candidates[0], candidates[1]), true);
  assert.equal(canFlyTogether(candidates[0], candidates[5]), false, "a miner at another center must not join");
  assert.equal(canFlyTogether(candidates[0], candidates[6]), false, "a combat pilot must not join a miner wing");
  const formed = h.wings.planAndForm(candidates);
  assert.equal(formed.formed.length, 1);
  assert.equal(formed.formed[0].wing.members.length, 4);
  assert.deepEqual(formed.singles.map((member) => member.characterID).sort((a, b) => a - b), [205, 206, 207]);
  assert.equal(h.engine.list().length, 1);
});

test("W3 dissolve clears the lead record and every member pointer; a replay is a no-op", () => {
  const h = harness();
  crew(h, [301, 302, 303, 304]);
  const wingID = h.wings.planAndForm(crew(h, [301, 302, 303, 304])).formed[0].wing.wingID;
  const logsBefore = h.logs.length;
  const dissolved = h.wings.dissolve(wingID);
  assert.equal(dissolved.success, true);
  assert.equal(dissolved.wing, null);
  // The lead row keeps a SOLO flight; every other member row points at nothing.
  assert.equal(h.rows.get(301).flight.flightID, "corp:301");
  assert.equal(h.rows.get(301).flight.members.length, 1);
  for (const id of [302, 303, 304]) {
    assert.equal(h.rows.get(id).flight.flightID, undefined, "the foundation deletes the member pointer");
    assert.equal(h.rows.get(id).flight.wingLeadID, undefined);
  }
  assert.equal(h.logs.length, logsBefore + 1);
  assert.equal(h.wings.get(302), null, "a dropped member is solo, not in a wing");
  const replay = h.wings.dissolve(wingID);
  assert.equal(replay.replayed, true);
  assert.equal(h.logs.length, logsBefore + 1, "a replay must not log a second dissolve");
});

test("W4 an op draft breaks the wing: drafted members leave, the rest re-form under the same lead", () => {
  const h = harness();
  crew(h, [401, 402, 403, 404]);
  const wing = h.wings.planAndForm(crew(h, [401, 402, 403, 404])).formed[0].wing;
  const result = h.wings.breakForOp([402, 403], { opID: "op-1" });
  assert.equal(result.success, true);
  assert.equal(result.broken.length, 1);
  assert.deepEqual(result.broken[0].remaining, [401, 404]);
  assert.equal(result.broken[0].leaderID, 401);
  const kept = h.rows.get(401).flight;
  assert.equal(kept.flightID, wing.wingID);
  assert.deepEqual(kept.members.map((member) => member.characterID), [401, 404]);
  for (const id of [402, 403]) {
    assert.equal(h.rows.get(id).flight.flightID, undefined, "the foundation deletes the member pointer");
    assert.equal(h.wings.get(id), null);
  }
  assert.deepEqual(kept.members.map((member) => member.tripKey), ["pcs:401:3", "pcs:404:6"]);
  assert.ok(h.logs.some((line) => line.includes("op=op-1")), h.logs.join("\n"));
  const logsBefore = h.logs.length;
  const replay = h.wings.breakForOp([402, 403], { opID: "op-1" });
  assert.equal(replay.replayed, true);
  assert.equal(h.logs.length, logsBefore, "a replayed draft writes and logs nothing");
});

test("W5 a drafted lead: survivors re-form on a fresh lead, the old lead goes solo", () => {
  const h = harness();
  crew(h, [501, 502, 503, 504]);
  const wing = h.wings.planAndForm(crew(h, [501, 502, 503, 504])).formed[0].wing;
  const result = h.wings.breakForOp([501, 502], { opID: "op-2" });
  assert.equal(result.broken.length, 1);
  assert.deepEqual(result.broken[0].remaining, [503, 504]);
  const reWing = h.rows.get(503).flight;
  assert.equal(reWing.flightID, "corp_wing:503", "a fresh lead owns the re-formed wing");
  assert.equal(reWing.leadCharacterID, 503);
  assert.deepEqual(reWing.members.map((member) => member.characterID), [503, 504]);
  assert.notEqual(wing.wingID, reWing.flightID);
  assert.equal(h.rows.get(501).flight.flightID, "corp:501", "the old lead keeps a solo flight");
  assert.equal(h.rows.get(501).flight.members.length, 1);
  assert.equal(h.rows.get(502).flight.flightID, undefined);
  assert.equal(h.wings.get(501), null);
  assert.equal(h.wings.get(503).wingID, "corp_wing:503");

  // The whole wing drafted: nobody stays in a wing.
  crew(h, [511, 512, 513, 514]);
  h.wings.planAndForm(crew(h, [511, 512, 513, 514]));
  const all = h.wings.breakForOp([511, 512, 513, 514], { opID: "op-3" });
  assert.deepEqual(all.broken[0].remaining, []);
  for (const id of [511, 512, 513, 514]) assert.equal(h.wings.get(id), null);
});

test("W6 a lost hull never strands the wing: >=2 re-form, one survivor goes solo", () => {
  const h = harness();
  crew(h, [601, 602, 603, 604]);
  const wingID = h.wings.planAndForm(crew(h, [601, 602, 603, 604])).formed[0].wing.wingID;
  const lost = h.wings.onMemberLost(602);
  assert.equal(lost.success, true);
  assert.equal(lost.wing.members.length, 3);
  assert.deepEqual(lost.wing.members.map((member) => member.characterID), [601, 603, 604]);
  // The per-member loss keeps its trip key for the settle (BC4/C3 mirror).
  assert.deepEqual(lost.wing.losses.map((loss) => [loss.characterID, loss.tripKey, loss.killed]), [[602, "pcs:602:1", true]]);
  assert.equal(h.wings.onMemberLost(602).replayed, true, "a loss replay books/logs nothing second");
  // The lead dies: the survivors re-form on a fresh lead and the losses move.
  const lostLead = h.wings.onMemberLost(601);
  assert.equal(lostLead.wing.wingID, "corp_wing:603");
  assert.equal(lostLead.wing.leaderID, 603);
  assert.equal(lostLead.wing.losses.length, 2);
  assert.equal(h.rows.get(601).flight.members.length, 1);
  // Down to one: the last member is solo, never a wing of one.
  const solo = h.wings.onMemberLost(603);
  assert.equal(solo.wing, null);
  assert.equal(h.rows.get(604).flight.flightID, undefined);
  assert.equal(h.wings.get(604), null);
  assert.ok(h.logs.filter((line) => line.includes("member-lost") || line.includes("lost ")).length >= 3);
});

test("W7 output is logged once per wing key and never booked a second time", () => {
  const h = harness();
  crew(h, [701, 702, 703, 704]);
  const wingID = h.wings.planAndForm(crew(h, [701, 702, 703, 704])).formed[0].wing.wingID;
  const logsBefore = h.logs.length;
  const first = h.wings.recordOutput(wingID, { key: "win-1", activity: "mining", gross: 1000, units: 50 });
  assert.equal(first.success, true);
  assert.equal(first.replayed, false);
  assert.equal(h.logs.length, logsBefore + 1);
  assert.match(h.logs[h.logs.length - 1], /output corp_wing:701.*key=win-1.*gross=1000.*units=50/);
  assert.deepEqual(h.rows.get(701).flight.wingOutputs, ["win-1"]);
  const replay = h.wings.recordOutput(wingID, { key: "win-1", activity: "mining", gross: 1000, units: 50 });
  assert.equal(replay.replayed, true);
  assert.equal(h.logs.length, logsBefore + 1, "a replayed output logs nothing second");
  assert.equal(h.wings.recordOutput(wingID, { key: "win-2", activity: "mining", gross: 2000, units: 80 }).replayed, false);
  assert.equal(h.logs.length, logsBefore + 2);
  // Wings never touch money/ore: the settle keeps the booking keys (design 5).
  assert.equal(h.rows.get(701).wallet, undefined);
});

test("W8 the playerCorpFlightsEnabled switch gates formation; cleanup still runs when off", () => {
  const h = harness({ enabled: false });
  crew(h, [801, 802, 803, 804]);
  const skipped = h.wings.planAndForm(crew(h, [801, 802, 803, 804]));
  assert.equal(skipped.success, false);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.errorMsg, "PLAYER_CORP_FLIGHTS_DISABLED");
  assert.equal(h.logs.length, 0);
  assert.equal(h.engine.list().length, 0);
  for (const id of [801, 802, 803, 804]) assert.equal(h.rows.get(id).flight.members, undefined);
  // Switch on, form, switch off mid-op: cleanup must still clear the pointers.
  h.setEnabled(true);
  const wingID = h.wings.planAndForm(crew(h, [801, 802, 803, 804])).formed[0].wing.wingID;
  h.setEnabled(false);
  assert.equal(h.wings.recordOutput(wingID, { key: "off" }).skipped, true);
  assert.equal(h.wings.dissolve(wingID).success, true);
  assert.equal(h.rows.get(801).flight.members.length, 1);
  assert.equal(h.rows.get(802).flight.flightID, undefined);
});

test("W9 after a restart the wing is rebuilt from the saved rows, not re-formed", () => {
  const h = harness();
  crew(h, [901, 902, 903, 904]);
  const wing = h.wings.planAndForm(crew(h, [901, 902, 903, 904])).formed[0].wing;
  // Restart: a fresh foundation + a fresh wings module over the same rows.
  const logs2 = [];
  const engine2 = createCorpFlights({
    readRow: (id) => h.rows.get(Number(id)) || null,
    saveRow: (row) => { h.rows.set(Number(row.characterID), broadcast(row)); return { success: true }; },
    getMember: (id) => { const row = h.rows.get(Number(id)); return row ? { characterID: Number(id), careerRole: row.careerRole } : null; },
    createTravel: () => { throw new Error("wings must not build travel"); },
    ownerPorts: {}, identity: {},
    now: () => 2_000_000,
    log: { info: (line) => logs2.push(line) },
  });
  const restarted = createCorpWings({
    engine: engine2,
    readRow: (id) => h.rows.get(Number(id)) || null,
    saveRow: (row) => { h.rows.set(Number(row.characterID), broadcast(row)); return { success: true }; },
    isEnabled: () => true,
    now: () => 2_000_000,
    log: { info: (line) => logs2.push(line) },
  });
  const loaded = restarted.get(902);
  assert.ok(loaded, "a member row pointer must find the wing after a restart");
  assert.equal(loaded.wingID, wing.wingID);
  assert.equal(loaded.members.length, 4);
  assert.equal(loaded.role, ROLE);
  assert.equal(loaded.centerID, CENTER_A);
  const replay = restarted.planAndForm(crew(h, [901, 902, 903, 904]));
  assert.equal(replay.formed[0].replayed, true, "the same wing is not formed twice");
  assert.equal(logs2.filter((line) => line.startsWith("[PlayerCorpWings] form")).length, 0);
  assert.equal(restarted.dissolve(wing.wingID).success, true);
  assert.equal(h.rows.get(901).flight.members.length, 1);
  assert.equal(h.rows.get(904).flight.flightID, undefined);
});

test("W10 BC4 shape: members[] tripKey/killed, member pointers, and the loss mirror", () => {
  const h = harness();
  crew(h, [1001, 1002, 1003, 1004]);
  h.wings.planAndForm(crew(h, [1001, 1002, 1003, 1004]));
  const leadFlight = h.rows.get(1001).flight;
  for (const member of leadFlight.members) {
    assert.equal(typeof member.characterID, "number");
    assert.match(member.tripKey, /^pcs:\d+:\d+$/);
    assert.equal(member.killed, undefined, "no killed mark on a healthy member");
  }
  for (const id of [1002, 1003, 1004]) {
    assert.equal(h.rows.get(id).flight.members, undefined, "a member row does not duplicate the wing record");
    assert.equal(h.rows.get(id).flight.wingLeadID, 1001);
  }
  const mover = h.engine.get(1001);
  assert.equal(mover.members.length, 4, "the mover is the multi-actor flight (BC4)");
  assert.deepEqual(mover.actorIDs, [1001, 1002, 1003, 1004]);
  const lost = h.wings.onMemberLost(1004, { tripKey: "pcs:1004:7" });
  assert.equal(lost.wing.losses.length, 1);
  assert.deepEqual(lost.wing.losses[0], { characterID: 1004, tripKey: "pcs:1004:7", killed: true, atMs: 1_000_000 });
  assert.equal(h.rows.get(1001).flight.wingLosses.length, 1, "the per-member loss survives the re-form on the lead row");
});

test("W11 a member never flies in two wings: joining another wing re-forms the old one", () => {
  const h = harness();
  crew(h, [1101, 1102, 1103, 1104]);
  const first = h.wings.planAndForm(crew(h, [1101, 1102, 1103, 1104])).formed[0].wing;
  const second = h.wings.form(crew(h, [1103, 1104], ROLE, CENTER_B));
  assert.equal(second.success, true);
  assert.equal(second.wing.wingID, "corp_wing:1103");
  assert.equal(second.wing.members.length, 2);
  // The old wing kept its two remaining members on the same lead.
  const kept = h.wings.get(1101);
  assert.equal(kept.wingID, first.wingID);
  assert.deepEqual(kept.members.map((member) => member.characterID), [1101, 1102]);
  assert.deepEqual(h.rows.get(1101).flight.members.map((member) => member.characterID), [1101, 1102]);
  // The movers fly where their wing is; nobody stays mapped to two.
  assert.equal(h.rows.get(1103).flight.leadCharacterID, 1103);
  assert.equal(h.engine.get(1103).members.length, 2);
  assert.equal(h.engine.get(1101).members.length, 2);
  assert.equal(h.wings.get(1104).wingID, "corp_wing:1103");
});

// fixR9w (FINAL-87-R8 A + B): the module keeps every member's flight. The wing
// below IS flying (a journey on the lead's mover, as the composition's window
// start leaves it); each lifecycle step must leave every member with exactly
// one mover that still carries the journey (owned by its own mover's lead).
function fly(h, leadID) {
  const mover = h.engine.get(leadID);
  mover.missionJourney = {
    ownerID: `corp_work:${leadID}`, kind: "corp_work", status: "outbound",
    destination: { systemID: 30000144, anchorID: 40009001 }, systemIDs: [30000142, 30000144], cursor: 0,
  };
  mover.phase = "mission_transit";
  mover.nextTransitionAtMs = 1_100_000;
  h.engine.saveFlight(leadID, {});
  return mover;
}
function assertOneFlight(h, ids, label) {
  for (const id of ids) {
    const mover = h.engine.get(id);
    assert.ok(mover, `${label}: ${id} has a mover`);
    assert.equal(h.engine.list().filter((entry) => entry.members.some((m) => Number(m.characterID) === id)).length, 1, `${label}: ${id} on one mover`);
    assert.ok(mover.missionJourney, `${label}: ${id} keeps the journey`);
    assert.equal(mover.missionJourney.ownerID, `corp_work:${mover.characterID}`, `${label}: ${id}'s journey owner`);
    assert.equal(h.rows.get(mover.characterID).flight.missionJourney.ownerID, `corp_work:${mover.characterID}`, `${label}: saved`);
  }
}
test("W12 (fixR9w) a wing in flight: lead leaves / rider leaves / chunk cut - every member keeps one mover and the journey", () => {
  // lead leaves, 3 survivors re-form around the new lead with the journey
  const h = harness();
  crew(h, [1201, 1202, 1203, 1204]);
  h.wings.planAndForm(crew(h, [1201, 1202, 1203, 1204]));
  fly(h, 1201);
  h.wings.breakForOp([1201], { opID: "op-lead" });
  assertOneFlight(h, [1201, 1202, 1203, 1204], "lead left");
  assert.equal(h.engine.get(1202).flightID, "corp_wing:1202");
  assert.deepEqual(h.engine.get(1202).actorIDs, [1202, 1203, 1204]);
  assert.equal(h.engine.get(1201).flightID, "corp:1201");
  // a rider leaves: it flies on alone, the wing keeps the journey
  h.wings.breakForOp([1203], { opID: "op-rider" });
  assertOneFlight(h, [1201, 1202, 1203, 1204], "rider left");
  assert.deepEqual(h.engine.get(1202).actorIDs, [1202, 1204]);
  // the lead of the two leaves: the last member flies on alone (a wing of one is no wing)
  h.wings.breakForOp([1202], { opID: "op-lead2" });
  assertOneFlight(h, [1201, 1202, 1203, 1204], "down to solos");
  assert.equal(h.engine.get(1204).flightID, "corp:1204");
  assert.equal(h.wings.get(1204), null);
  // a whole-wing dissolve: everyone flies on solo
  crew(h, [1211, 1212, 1213]);
  const wingID = h.wings.planAndForm(crew(h, [1211, 1212, 1213])).formed[0].wing.wingID;
  fly(h, 1211);
  h.wings.dissolve(wingID);
  assertOneFlight(h, [1211, 1212, 1213], "dissolved");
  // the chunk cut of FINAL-87-R8 A: form() takes every flyer of a flying wing
  // out one by one; the last one left has its mover and journey.
  crew(h, [1220, 1221, 1222, 1223, 1224]);
  h.wings.planAndForm(crew(h, [1221, 1222, 1223, 1224]));
  fly(h, 1221);
  const result = h.wings.planAndForm(crew(h, [1220, 1221, 1222, 1223, 1224]));
  assert.equal(result.success, true);
  assert.ok(h.engine.get(1224), "the fifth member of the cut wing still has a mover");
  assert.ok(h.engine.get(1224).missionJourney, "and its journey");
  assert.equal(h.engine.list().filter((entry) => entry.members.some((m) => Number(m.characterID) === 1224)).length, 1);
});
