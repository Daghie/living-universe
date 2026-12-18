"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createDestructionOutcomes } = require("../src/_secondary/capsuleerRecovery/outcomes");
const { createFlightLossRecovery } = require("../src/space/npc/ambientTraffic/livingFlightLossRecovery");
const { createNativeDestructionCommit } = require("../src/_secondary/capsuleerRecovery/nativeCommit");
function fixture(initial = {}) {
  let rows = structuredClone(initial), disk = structuredClone(initial), fail = false, consumes = 0, proof = false, lostReply = false;
  const receipts = new Set();
  const d = { storage: { list: () => structuredClone(rows), get: (_c, id) => structuredClone(rows[id] || null),
    put: (_c, id, row) => { rows[id] = structuredClone(row); if (fail) throw Error("flush failed");
      disk = structuredClone(rows); return structuredClone(row); } },
    describe: () => ({ pilotID: "same-pilot", issueToken: "original-fit", cloneHome: { stationID: 10, systemID: 1 } }),
    entitySnapshot: e => ({ itemID: e.itemID }), recoverProof: () => proof,
    consume(row) { if (!receipts.has(row.id)) { consumes++; receipts.add(row.id); }
      if (lostReply) { lostReply = false; return false; } return true; } };
  let outcomes = createDestructionOutcomes(d);
  return { d, get outcomes() { return outcomes; }, get consumes() { return consumes; },
    prepare: () => outcomes.prepare({ itemID: 7, systemID: 2 }, { wreckID: 9, cargo: [{ typeID: 50, quantity: 1 }],
      wreck: { wreckID: 9, sourceEntityID: 7 }, wreckItems: [{ wreckItemID: 90, wreckID: 9, typeID: 50, quantity: 1 }] }, 0),
    restart() { rows = structuredClone(disk); outcomes = createDestructionOutcomes(d); },
    proof: v => { proof = v; }, fail: v => { fail = v; }, lostReply: () => { lostReply = true; } };
}
test("a retried preparation and confirmation republish the saved intent after a busy fence", () => {
  const f = fixture(), life = f.d.describe();
  f.outcomes.load();
  f.fail(true);
  assert.throws(f.prepare, /flush failed/);
  f.fail(false);
  const row = f.prepare();
  assert.equal(f.outcomes.pending(life)?.id, row.id);
  f.fail(true);
  assert.throws(() => f.outcomes.confirm(row.id, true, 5), /flush failed/);
  f.fail(false);
  f.outcomes.confirm(row.id, true, 6);
  assert.equal(f.outcomes.get(7)?.confirmedAtMs, 5);
  f.outcomes.tick(6);
  assert.equal(f.consumes, 1, "the confirmation retry schedules intake without waiting for a restart");
  f.outcomes.tick(60001);
  assert.equal(f.consumes, 1);
});

test("a pending completion retries its own fence without consuming the confirmed loss again", () => {
  const f = fixture(), writes = [];
  const put = f.d.storage.put, consume = f.d.consume;
  let busy = true, attempts = 0;
  f.d.consume = row => { attempts++; return consume(row); };
  f.d.storage.put = (collection, id, row) => {
    writes.push(row.phase);
    const saved = put(collection, id, row);
    if (busy && row.phase === "complete") throw Object.assign(Error("busy"), { pending: true });
    return saved;
  };
  f.restart();
  const row = f.prepare();
  f.outcomes.confirm(row.id, true, 5);
  f.outcomes.tick(5);
  assert.deepEqual(writes, ["prepared", "confirmed", "complete"]);
  assert.equal(f.outcomes.get(7), null, "an unacknowledged tombstone stays private");
  busy = false;
  f.outcomes.tick(1005);
  f.outcomes.tick(60005);
  assert.equal(f.outcomes.get(7).completedAtMs, 5);
  assert.equal(attempts, 1);
  assert.equal(f.outcomes.status().queued, 0);
});

test("prepared intent freezes home and fit, but missing hull alone cannot create a clone", () => {
  const f = fixture(), row = f.prepare(); f.restart(); f.outcomes.tick(60_000);
  assert.equal(f.consumes, 0); assert.equal(f.outcomes.get(7), null);
  assert.equal(row.pilot.issueToken, "original-fit"); assert.equal(row.pilot.cloneHome.stationID, 10);
  assert.equal(row.evidence.cargo[0].quantity, 1);
});
test("confirmed successful removal survives restart and consumes its original outcome once", () => {
  const f = fixture(), row = f.prepare(); f.outcomes.confirm(row.id, true, 5); f.restart();
  f.outcomes.tick(5); f.outcomes.tick(6); f.restart(); f.outcomes.tick(60_000);
  assert.equal(f.consumes, 1); assert.equal(f.outcomes.get(7).phase, "complete");
  assert.throws(() => f.outcomes.confirm(row.id, false, 10), /REMOVAL_REQUIRED/);
});
test("interrupted preparation confirmation requires a linked wreck AND absent original hull", () => {
  const f = fixture(); f.prepare(); f.restart(); f.proof(true); f.outcomes.tick(60_000);
  assert.equal(f.consumes, 1); assert.equal(f.outcomes.get(7).phase, "complete");
});
test("lost intake reply adopts the durable loss receipt on a later deadline, once", () => {
  const f = fixture(), row = f.prepare(); f.outcomes.confirm(row.id, true, 5); f.lostReply(); f.outcomes.tick(5);
  f.restart(); f.outcomes.tick(60_005); assert.equal(f.consumes, 1);
  assert.equal(f.outcomes.get(7).phase, "complete");
});
test("failed prepare and unsuccessful removal do not authorize ship replacement", () => {
  const f = fixture(); f.fail(true); assert.throws(f.prepare, /flush failed/); f.restart();
  f.fail(false); const row = f.prepare(); f.outcomes.cancel(row.id, 1); f.restart(); f.outcomes.tick(60_000);
  assert.equal(f.consumes, 0); assert.equal(f.outcomes.get(7), null);
});
test("physical projection polling waits for a confirmed native outcome before loss or cargo booking", () => {
  const actor = { actorID: "a", liveEntityID: 7 }, flight = { entityIDs: [7], flightID: "f" };
  let calls = 0;
  const recovery = createFlightLossRecovery({ getFlightActors: () => [actor], getLiveEntities: () => [],
    getStoredHull: () => null, confirmedLoss: () => null, markFlightDirty() {},
    recordShipDestruction: () => { calls++; } });
  assert.equal(recovery.handleLoss(null, flight, {}, 100), true);
  assert.equal(calls, 0); assert.equal(flight.lastError, "PHYSICAL_LOSS_EVIDENCE_PENDING");
  assert.equal(actor.liveEntityID, 7); assert.equal(flight.nextTransitionAtMs, 60_100);
});
test("a due destruction visits one indexed intent among 11,000 unrelated completed rows", () => {
  const initial = {};
  for (let i = 0; i < 11000; i++) initial[`old:${i}`] = { id: `old:${i}`, phase: "complete" };
  const f = fixture(initial);
  const row = f.prepare(); f.outcomes.confirm(row.id, true, 5);
  assert.deepEqual(f.outcomes.tick(5, { limit: 1 }), { visited: 1, queued: 0 });
  assert.equal(f.consumes, 1); assert.equal(f.outcomes.status().dueVisits, 1);
});
for (const point of ["remove", "wreck", "dropHull", "flush", "confirmation"]) {
  test(`prepared native destruction completes the same rolled custody after interrupted ${point}`, () => {
    const f = fixture(); let hull = { itemID: 7, livingUniverseActorID: "same-pilot", capsuleerIssueToken: "original-fit" };
    let fail = point, drops = [], committed = false, removes = 0;
    f.d.commitRemoval = createNativeDestructionCommit({ live: () => hull, stored: () => null,
      remove() { if (fail === "remove") { fail = ""; return false; }
        if (hull) { removes++; hull = null; } return true; },
      wreck(row) { drops = structuredClone(row.evidence.wreckItems); if (fail === "wreck") { fail = ""; return false; } return true; },
      dropHull() { if (fail === "dropHull") { fail = ""; return false; } return true; },
      flush() { if (fail === "flush") { fail = ""; return false; } committed = true; return true; },
    });
    const row = f.prepare(); if (point === "confirmation") f.fail(true);
    assert.throws(() => f.outcomes.confirm(row.id, true, 5));
    assert.equal(f.consumes, 0); f.fail(false); f.restart();
    f.outcomes.tick(60_005); assert.equal(f.outcomes.get(7).phase, "complete");
    assert.equal(removes, 1); assert.equal(committed, true);
    assert.deepEqual(drops, row.evidence.wreckItems); assert.equal(f.consumes, 1);
    // Confirmation replay must not recreate contents after a player loots.
    drops = []; f.outcomes.confirm(row.id, true, 60_006); assert.deepEqual(drops, []);
  });
}
test("native commit refuses a different pilot or newly issued fit at the same numeric entity ID", () => {
  const f = fixture(), row = f.prepare(); let removes = 0;
  const commit = createNativeDestructionCommit({ live: () => ({ itemID: 7, livingUniverseActorID: "same-pilot", capsuleerIssueToken: "replacement-fit" }),
    stored: () => null, remove: () => { removes++; return true; } });
  assert.throws(() => commit(row, 1), /OWNER_COLLISION/); assert.equal(removes, 0);
});
test("reused transient entity IDs retain separate pilot-life outcome receipts", () => {
  const f = fixture(), first = f.prepare(); f.outcomes.confirm(first.id, true, 1); f.outcomes.tick(1);
  f.d.describe = () => ({ pilotID: "same-pilot", generation: 1, issueToken: "next-fit" });
  const second = f.outcomes.prepare({ itemID: 7, systemID: 2 }, { wreckID: 10 }, 10);
  assert.notEqual(second.id, first.id);
  assert.equal(f.outcomes.get(7, { actorID: "same-pilot", stockReservationID: "next-fit", stockGeneration: 1 }), null);
  f.outcomes.confirm(second.id, true, 11); f.outcomes.tick(11); f.restart();
  assert.equal(f.outcomes.get(7).id, second.id); assert.equal(f.consumes, 2);
});

test("pending native custody is indexed by owner, world, pilot, issue and generation until settled", () => {
  const f = fixture(), life = { ownerKind: "livingUniverse", worldCreatedAtMs: 20,
    pilotID: "same-pilot", issueToken: "original-fit", generation: 2 };
  f.d.describe = () => life;
  const row = f.prepare(); f.restart();
  assert.equal(f.outcomes.pending(life).id, row.id);
  for (const changed of [{ ownerKind: "industrialHirelings" }, { worldCreatedAtMs: 21 },
    { pilotID: "other-pilot" }, { issueToken: "replacement-fit" }, { generation: 3 }]) {
    assert.equal(f.outcomes.pending({ ...life, ...changed }), null);
  }
  f.outcomes.confirm(row.id, true, 1); f.restart();
  assert.equal(f.outcomes.pending(life).phase, "confirmed");
  f.outcomes.tick(1); assert.equal(f.outcomes.pending(life), null);
  f.d.describe = () => ({ ...life, generation: 3, issueToken: "next-fit" });
  const cancelled = f.prepare(); f.outcomes.cancel(cancelled.id, 2); f.restart();
  assert.equal(f.outcomes.pending(f.d.describe()), null);
});

test("failed compaction backs off one indexed outcome and restart retains the once-only receipt", () => {
  const f = fixture(); let finished = false;
  f.d.canCompact = () => finished;
  const row = f.prepare(); f.outcomes.confirm(row.id, true, 5); f.outcomes.tick(5);
  assert.equal(f.consumes, 1);
  finished = true; f.fail(true);
  assert.deepEqual(f.outcomes.tick(60_005, { budgetMs: 100, clock: () => 0 }), { visited: 1, queued: 1 });
  assert.deepEqual(f.outcomes.tick(60_005), { visited: 0, queued: 1 });
  f.fail(false); f.restart(); f.outcomes.tick(120_005);
  const tombstone = f.outcomes.resume({ itemID: 7, systemID: 2 });
  assert.equal(tombstone.phase, "complete"); assert.ok(tombstone.compactedAtMs);
  assert.deepEqual(tombstone.evidence, { wreckID: 9 });
  assert.equal(tombstone.entity, undefined); assert.equal(f.consumes, 1);
  assert.equal(f.outcomes.status().indexedEntities, 0);
  assert.deepEqual(f.outcomes.tick(120_006), { visited: 0, queued: 0 });
});

// b22 A2 follow-up: a consume that is only waiting on the persistence worker returns "pending".
// That is a wait: 1 s retry, no warning, no blocker save. A real refusal still warns and backs off 60 s.
function pendingFixture(reply) {
  const f = fixture(), errors = []; let calls = 0, saved = 0;
  f.d.error = e => errors.push(e.message);
  f.d.consume = () => { calls++; return reply(calls); };
  const put = f.d.storage.put; f.d.storage.put = (...a) => { saved++; return put(...a); };
  f.restart();
  const row = f.prepare(); f.outcomes.confirm(row.id, true, 5);
  return { f, errors, get calls() { return calls; }, get saved() { return saved; } };
}
test("a pending intake retries after 1 s with no warning and no blocker save, then completes once", () => {
  const p = pendingFixture(n => n < 3 ? "pending" : true);
  const before = p.saved;
  p.f.outcomes.tick(5);
  assert.equal(p.calls, 1); assert.deepEqual(p.errors, []); assert.equal(p.saved, before, "no blocker save for a wait");
  p.f.outcomes.tick(1004); assert.equal(p.calls, 1, "not before 1 s");
  p.f.outcomes.tick(1005); assert.equal(p.calls, 2);
  p.f.outcomes.tick(2005); assert.equal(p.calls, 3);
  assert.equal(p.f.outcomes.get(7).phase, "complete"); assert.deepEqual(p.errors, []);
  p.f.outcomes.tick(120_000); assert.equal(p.calls, 3, "completed once");
});
test("control: a real intake refusal still warns and waits 60 s", () => {
  const p = pendingFixture(n => n < 2 ? false : true);
  p.f.outcomes.tick(5);
  assert.deepEqual(p.errors, ["CAPSULEER_DESTRUCTION_INTAKE_PENDING"]);
  p.f.outcomes.tick(60_004); assert.equal(p.calls, 1);
  p.f.outcomes.tick(60_005); assert.equal(p.calls, 2);
  assert.equal(p.f.outcomes.get(7).phase, "complete");
});
