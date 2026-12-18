"use strict";

// P2 (D7 mirror closure, DESIGN-n1 sec 9 / DESIGN R2 part (b); W5 answers 30 Nov): the closure builder, tested without a
// store. unit F = flight row F + its flight cold row + every actor row in the batch whose flightID is F (+ each actor's
// actor cold row by id) + every encounter/retirement/ROAMING row in the batch that NAMES F (the same T1 JSON token scan,
// quoted string or number with non-digit boundaries - no field enumeration). A row naming several units merges them; a row
// naming none is loose (whole in FINAL). A MOVER (a stored flight whose actorIDs dropped X while X in this batch names
// F_new) unions the two flights; a dropped X deleted with the batch makes F FINAL. An add or a key deleted in the batch also
// makes a unit FINAL. RED on 38b369432 (the module does not exist there).
const test = require("node:test");
const assert = require("node:assert/strict");

const { planNpcClosures, isClosureClass, isNamingClass, rowClassOf, buildIdTokens, payloadHitsAnyId, payloadIdSet, payloadNamesId } =
  require("../src/gameStore/npcClosurePlan");

const SEP = "\u001f";
const F = n => `livingUniverseFlightsV2${SEP}${n}`;
const FC = n => `livingUniverseFlightsColdV1${SEP}${n}`;
const A = n => `livingUniverseActorsV2${SEP}${n}`;
const AC = n => `livingUniverseActorsColdV1${SEP}${n}`;
const E = n => `livingUniverseEncountersV2${SEP}${n}`;
const R = n => `livingUniverseRetirementsV2${SEP}${n}`;
const RG = n => `livingUniverseRoamingGroupsV2${SEP}${n}`;
const row = (key, payload, exists = true) => ({ key, json: JSON.stringify(payload), exists });
const keysOf = unit => unit.rows.map(r => r.key).sort();

const base = () => [
  row(F(1), { flightID: 1, systemID: 7, actorIDs: [10, 11] }),
  row(FC(1), { coldRev: 3 }),
  row(A(10), { actorID: 10, flightID: 1 }),
  row(AC(10), { coldRev: 2 }),
  row(A(11), { actorID: 11, flightID: 1 }),
  row(AC(11), { coldRev: 2 }),
  row(F(2), { flightID: 2, systemID: 9, actorIDs: [20] }),
  row(A(20), { actorID: 20, flightID: 2 }),
  row(AC(20), { coldRev: 1 }),
];

test("P2-a: a flight, its cold, its actors (+ cold) and the encounter/retirement naming it form ONE unit (token scan)", () => {
  const rows = base().concat([
    row(E(5), { encounterID: 5, attackerFlightIDs: [1], defenderFlightIDs: [1] }),
    row(R(7), { operationID: "r7", outgoingFlightID: "1", replacement: { flightIDs: ["1"] } }),
  ]);
  const { units, loose } = planNpcClosures(rows);
  assert.equal(loose.length, 0);
  const unit = units.find(candidate => keysOf(candidate).includes(F(1)));
  assert.deepEqual(keysOf(unit), [F(1), FC(1), A(10), AC(10), A(11), AC(11), E(5), R(7)].sort());
  assert.equal(unit.final, false);
  const other = units.find(candidate => keysOf(candidate).includes(F(2)));
  assert.deepEqual(keysOf(other), [F(2), A(20), AC(20)].sort());
});

test("P2-b: an actor naming a flight OUTSIDE the batch is its own unit; a naming row that names no batch flight is loose", () => {
  const rows = [
    row(F(1), { flightID: 1, systemID: 7 }),
    row(A(30), { actorID: 30, flightID: 99 }),
    row(AC(30), { coldRev: 1 }),
    row(E(6), { encounterID: 6, attackerFlightIDs: [77], defenderFlightIDs: [78] }),
  ];
  const { units, loose } = planNpcClosures(rows);
  assert.equal(units.length, 2);
  assert.deepEqual(keysOf(units.find(u => keysOf(u).includes(A(30)))), [A(30), AC(30)].sort());
  assert.deepEqual(loose.map(r => r.key), [E(6)]);
});

test("P2-c: a naming row naming two batch flights MERGES their units (one atomic unit, the row once)", () => {
  const rows = base().concat([row(E(8), { encounterID: 8, attackerFlightIDs: [1, 2] })]);
  const { units } = planNpcClosures(rows);
  const merged = units.filter(unit => keysOf(unit).includes(F(1)) || keysOf(unit).includes(F(2)));
  assert.equal(merged.length, 1, "the two flights are one unit");
  const keys = keysOf(merged[0]);
  for (const key of [F(1), FC(1), A(10), A(11), F(2), A(20), E(8)]) assert.ok(keys.includes(key), key);
  assert.equal(keys.filter(key => key === E(8)).length, 1, "the encounter appears once");
});

test("P2-d: an ADD in the unit (a key not stored) makes the whole unit FINAL; a key deleted in the batch too", () => {
  const added = base().map(entry => entry.key === A(11) ? { ...entry, exists: false } : entry);
  const unit = planNpcClosures(added).units.find(candidate => keysOf(candidate).includes(A(11)));
  assert.equal(unit.final, true);
  assert.equal(unit.reason, "add");
  const unit2 = planNpcClosures(base(), [AC(10)]).units.find(candidate => keysOf(candidate).includes(AC(10)));
  assert.equal(unit2.final, true);
  assert.equal(unit2.reason, "deleted");
});

test("P2-e (W5 movers): a stored flight that dropped actor X, with X in the batch naming another flight, unions both flights", () => {
  const rows = [
    row(F(1), { flightID: 1, systemID: 7, actorIDs: [10] }),      // stored f1 listed [10, 11]: 11 moved away
    row(F(2), { flightID: 2, systemID: 9, actorIDs: [12, 11] }),
    row(A(10), { actorID: 10, flightID: 1 }),
    row(A(11), { actorID: 11, flightID: 2 }),
    row(A(12), { actorID: 12, flightID: 2 }),
  ];
  const stored = new Map([["1", [10, 11]], ["2", [12]]]);
  const { units, memberReads } = planNpcClosures(rows, [], { storedActorIDsByFlight: stored });
  assert.equal(units.length, 1, "F_old and F_new are ONE unit");
  assert.equal(memberReads, 2, "both flights' membership was read");
  assert.deepEqual(keysOf(units[0]), [F(1), F(2), A(10), A(11), A(12)].sort());
});

test("P2-f (W5 movers): a dropped actor deleted with the batch makes the flight's unit FINAL", () => {
  const rows = [row(F(1), { flightID: 1, systemID: 7, actorIDs: [10] }), row(A(10), { actorID: 10, flightID: 1 })];
  const stored = new Map([["1", [10, 11]]]);
  const { units } = planNpcClosures(rows, [A(11), AC(11)], { storedActorIDsByFlight: stored });
  assert.equal(units[0].final, true);
  assert.equal(units[0].reason, "removed-member");
});

test("P2-g (W5 naming): a roamingGroups row naming a batch flight joins that unit; one naming none stays loose", () => {
  const rows = base().concat([
    // the token scan is a numeric-token match, so key names must not carry stray digits ("g2" would name flight 2)
    row(RG(1), { groups: { gg: { flightIDs: [1] } } }),
    row(RG(2), { groups: { gg: { flightIDs: [55] } } }),
  ]);
  const { units, loose } = planNpcClosures(rows);
  assert.ok(keysOf(units.find(unit => keysOf(unit).includes(F(1)))).includes(RG(1)));
  assert.deepEqual(loose.map(r => r.key), [RG(2)]);
});

test("P2-h: class pins and the T1 token matcher (quoted string or number with non-digit boundaries)", () => {
  for (const closureClass of ["livingUniverseActorsV2", "livingUniverseFlightsV2", "livingUniverseActorsColdV1", "livingUniverseFlightsColdV1"]) {
    assert.equal(isClosureClass(rowClassOf(closureClass + SEP + "1")), true, closureClass);
  }
  for (const namingClass of ["livingUniverseEncountersV2", "livingUniverseRetirementsV2", "livingUniverseRoamingGroupsV2"]) {
    assert.equal(isNamingClass(rowClassOf(namingClass + SEP + "1")), true, namingClass);
  }
  assert.equal(isClosureClass("livingEconomyJobsV2"), false);
  assert.equal(isNamingClass("livingEconomyJobsV2"), false);
  const tokens = buildIdTokens(["12", "abc"]);
  assert.equal(payloadHitsAnyId('{"flightID":12}', tokens), true, "numeric token with non-digit boundaries");
  assert.equal(payloadHitsAnyId('{"flightID":512}', tokens), false, "a longer number does not match");
  assert.equal(payloadHitsAnyId('{"name":"abc"}', tokens), true, "quoted string token");
});

test("P2-i (R38 R-P2-3): the one-pass id-token Set equals the reference matcher on every representative payload", () => {
  const ids = ["12", "7", "LEI-42", "g2"];
  const tokens = buildIdTokens(ids);
  const scanSet = new Set(ids);
  const payloads = [
    '{"flightID":12}',                 // a numeric value
    '{"flightID":512}',                // a longer number (no substring match)
    '{"note":"gate 12 open"}',         // digits inside a quoted string still match (the reviewed T1 rule)
    '{"x":12.5}',                      // a decimal's integer part is its own run
    '{"g":"g2"}',                      // a quoted string equal to the id
    '{"id":"LEI-42"}',                 // a quoted prefixed id
    '{"id":"LEI-42x"}',                // a longer quoted string (no match)
    '[112, 1200, "7"]',                // number runs and a quoted numeric
    '{"waypoints":[{"systemID":7001,"arriveAtMs":100017}]}',
  ];
  for (const json of payloads) {
    let setHit = false;
    for (const token of payloadIdSet(json)) if (scanSet.has(token)) { setHit = true; break; }
    assert.equal(setHit, payloadHitsAnyId(json, tokens), `the one-pass Set and the reference matcher disagree on ${json}`);
    // R38 06:07 C-2: the span matcher (the production scan) is the same membership test without building the per-payload Set
    assert.equal(payloadNamesId(json, scanSet), payloadHitsAnyId(json, tokens), `the span matcher and the reference matcher disagree on ${json}`);
  }
});
