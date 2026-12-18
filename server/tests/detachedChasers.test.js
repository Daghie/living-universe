"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDetachedChasers, MAX_CHASERS } = require("../src/space/npc/ambientTraffic/livingDetachedChasers");

const rec = (i, extra = {}) => ({ chaseID: `c${i}`, actorID: `a${i}`, parentFlightID: `f${i % 3}`, pseudoID: `f${i % 3}~c${i}`, fromSystemID: 1, systemID: 2, startedAtMs: 0, entityID: i, ...extra });

test("registry: by actor / parent / system, one chaser per actor, removal unlinks everything", () => {
  const r = createDetachedChasers();
  assert.equal(r.add(rec(1)), true);
  assert.equal(r.add(rec(1, { chaseID: "other" })), false, "an actor is detached once");
  r.add(rec(2)); r.add(rec(4, { systemID: 9 }));
  assert.equal(r.byActor("a1").chaseID, "c1");
  assert.deepEqual(r.ofParent("f1").map(x => x.chaseID).sort(), ["c1", "c4"]);
  assert.deepEqual(r.inSystem(2).map(x => x.chaseID).sort(), ["c1", "c2"]);
  assert.equal(r.hasParent("f0"), false);
  r.remove("c1");
  assert.equal(r.byActor("a1"), null);
  assert.deepEqual(r.ofParent("f1").map(x => x.chaseID), ["c4"]);
  assert.equal(r.remove("c1"), null, "idempotent");
});

test("registry is bounded and clears completely", () => {
  const r = createDetachedChasers();
  for (let i = 0; i < MAX_CHASERS + 10; i += 1) r.add(rec(i));
  assert.equal(r.size(), MAX_CHASERS);
  for (const x of r.all()) r.remove(x.chaseID);
  assert.equal(r.size(), 0);
  assert.equal(r.hasParent("f0"), false);
  assert.deepEqual(r.inSystem(2), []);
});
