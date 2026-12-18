"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionReader, encounterSharesFaction } = require("../src/space/npc/ambientTraffic/livingConflictFactions");

// SPEC-pirate-friendship-ongrid-20261103 row F1. Owner rule of 02 Nov 2026: Angel Cartel (500011),
// Guristas (500010) and Serpentis (500020) are friendly to each other; Blood Raiders (500012) and
// Sansha (500019) are hostile to everyone. The reader is the single consumer of factionFriendship.
// Each record's corporation ID doubles as its employer faction here.
const reader = () => createFactionReader({}, id => ({ factionID: id }));
const of = factionID => ({ corporationID: factionID });
const both = (r, a, b, method) => [r[method](of(a), of(b)), r[method](of(b), of(a))];

test("F1: the pirate trio are friends, not opponents, both ways", () => {
  const r = reader();
  for (const [a, b] of [[500011, 500010], [500011, 500020], [500010, 500020]]) {
    assert.deepEqual(both(r, a, b, "opponents"), [false, false], `${a}-${b} opponents`);
    assert.deepEqual(both(r, a, b, "friendly"), [true, true], `${a}-${b} friendly`);
  }
  assert.deepEqual(both(r, 500001, 500003, "opponents"), [false, false], "Caldari-Amarr");
});

test("F1 control: Blood Raiders, Sansha and rival empires stay opponents; equal and unknown factions do not", () => {
  const r = reader();
  for (const [a, b] of [[500011, 500012], [500012, 500019], [500019, 500020], [500001, 500004]]) {
    assert.deepEqual(both(r, a, b, "opponents"), [true, true], `${a}-${b}`);
  }
  for (const pirate of [500010, 500011, 500012, 500019, 500020]) {
    for (const empire of [500001, 500002, 500003, 500004]) {
      assert.deepEqual(both(r, pirate, empire, "opponents"), [true, true], `${pirate}-${empire}`);
    }
  }
  assert.equal(r.opponents(of(500011), of(500011)), false, "equal factions");
  assert.equal(r.opponents(of(0), of(500011)), false, "a 0 faction is no opponent");
  assert.equal(r.opponents(of(500011), of(0)), false);
});

test("F1: friendly() is false for a 0 faction and true for equal factions", () => {
  const r = reader();
  assert.equal(r.friendly(of(0), of(500011)), false);
  assert.equal(r.friendly(of(500011), of(0)), false);
  assert.equal(r.friendly(of(0), of(0)), false);
  assert.equal(r.friendly(of(500012), of(500012)), true);
  assert.equal(r.friendly(of(500012), of(500019)), false);
});

test("F1: encounterSharesFaction tells equal from friendly and keeps its boolean default", () => {
  const state = { flights: { a: of(500020), b: of(500011), c: of(500020), d: of(500012) } };
  const r = createFactionReader(state, id => ({ factionID: id }));
  const encounter = defenders => ({ attackerFlightID: "a", defenderFlightIDs: defenders });
  assert.equal(encounterSharesFaction(state, encounter(["b"]), r), true);
  assert.equal(encounterSharesFaction(state, encounter(["b"]), r, { detail: true }), "friendly");
  assert.equal(encounterSharesFaction(state, encounter(["c"]), r, { detail: true }), "same");
  assert.equal(encounterSharesFaction(state, encounter(["b", "c"]), r, { detail: true }), "same", "equal outranks friendly");
  assert.equal(encounterSharesFaction(state, encounter(["d"]), r), false);
  assert.equal(encounterSharesFaction(state, encounter(["d"]), r, { detail: true }), false);
});
