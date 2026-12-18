"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { freezeCargo, loseCargo, remainingCargo, stripReturnedCargo } = require("../src/_secondary/capsuleerRecovery/freightCustody");
const { createFreightRecovery } = require("../src/_secondary/capsuleerRecovery/freightRecovery");
const [employer] = EMPLOYERS;
const trip = { corporationID: employer.corporationID, stationID: 10, destinationStationID: 20,
  token: "original-shipment", items: [{ typeID: 1, quantity: 11 }], nowMs: 1 };
function harness() {
  let cache = new Map(), disk = new Map(), fail = "";
  const copy = value => value == null ? value : structuredClone(value);
  const ports = { read: id => copy(cache.get(id)), write: (id, value) => {
    if (fail === "write") { fail = ""; return false; } cache.set(id, copy(value)); return true;
  }, remove: id => { cache.delete(id); return true; }, flush: () => {
    if (fail === "before") { fail = ""; throw Error("interrupted-before-commit"); }
    disk = new Map([...cache].map(([id, row]) => [id, copy(row)]));
    if (fail === "after") { fail = ""; throw Error("interrupted-after-commit"); }
  }, authorize: () => true };
  let pool = createFactionResources(ports);
  pool.credit({ ...trip, token: "initial-stock" }); pool.transfer(trip);
  return { get pool() { return pool; }, fail: value => { fail = value; },
    restart() { cache = new Map([...disk].map(([id, row]) => [id, copy(row)])); pool = createFactionResources(ports); },
    portion: (id, quantity, disposition, nowMs = 100) => ({ ...trip, originalItems: trip.items,
      portionID: id, items: [{ typeID: 1, quantity }], disposition, nowMs,
      arrivedStationID: disposition === "returned" ? 10 : disposition === "delivered" ? 20 : 0 }),
  };
}
test("frozen cargo stays on its original hull; surviving shares never acquire lost goods", () => {
  const job = { jobID: "job", typeID: 1, quantity: 11, cargoActorIDs: ["a", "b", "c"] };
  const cargo = freezeCargo(job, {}, {}, 3);
  assert.deepEqual(Object.values(cargo).map(row => row.items[0].quantity), [4, 4, 3]);
  assert.equal(loseCargo(job, ["b"], 10), 4); assert.equal(loseCargo(job, ["b"], 20), 0);
  assert.equal(remainingCargo(job), 7);
  freezeCargo(job, {}, {}, 2);
  assert.equal(job.carrierCargoByActorID.a.items[0].quantity, 4);
  assert.equal(job.carrierCargoByActorID.c.items[0].quantity, 3);
});
test("loss plus survivor delivery accounts exactly the source debit", () => {
  const h = harness(); h.pool.settleTransferPortion(h.portion("dead", 4, "lost"));
  h.pool.settleTransferPortion(h.portion("alive", 7, "delivered")); h.restart();
  assert.equal(h.pool.available(employer.factionID, 1, 10), 0);
  assert.equal(h.pool.available(employer.factionID, 1, 20), 7);
  assert.equal(h.pool.settleTransferPortion(h.portion("alive", 7, "delivered")).replayed, true);
  assert.equal(h.pool.settleTransfer({ ...trip, delivered: true }).success, false);
});
test("a confirmed whole-job loss settles every frozen carrier without a refund", () => {
  const h = harness(), job = { jobID: trip.token, corporationID: trip.corporationID,
    sourceStationID: 10, destinationStationID: 20, typeID: 1, quantity: 11, status: "lost" };
  freezeCargo(job, { actorIDs: ["a", "b"] }, { a: { role: "hauler" }, b: { role: "hauler" } }, 2);
  const recovery = createFreightRecovery({ pool: () => h.pool, persist() {} });
  recovery.faction(job, 100); h.restart(); recovery.faction(job, 101);
  assert.equal(h.pool.getOperation(trip.corporationID, trip.token).status, "lost");
  assert.equal(h.pool.available(employer.factionID, 1, 10), 0);
  assert.equal(h.pool.available(employer.factionID, 1, 20), 0);
  assert.equal(remainingCargo(job), 0);
});
test("custody return removes only the actual returned loose goods from surviving hull snapshots", () => {
  const saved = { cargo: [{ typeID: 1, quantity: 3, moduleID: 50 }, { typeID: 1, quantity: 9, freightJobID: "job" },
    { typeID: 2, quantity: 7 }, { typeID: 1, quantity: 4, freightJobID: "other" }] };
  stripReturnedCargo(saved, [{ typeID: 1, quantity: 6 }], "job");
  assert.deepEqual(saved.cargo.map(row => row.quantity), [3, 3, 7, 4]);
});
test("cargo for a different shipment cannot be removed ahead of the returned job's goods", () => {
  const saved = { cargo: [{ typeID: 1, quantity: 4, freightJobID: "other" },
    { typeID: 1, quantity: 6, freightJobID: "return" }, { typeID: 1, quantity: 2, cargoPurpose: "mining" }] };
  stripReturnedCargo(saved, [{ typeID: 1, quantity: 6 }], "return");
  assert.deepEqual(saved.cargo, [{ typeID: 1, quantity: 4, freightJobID: "other" },
    { typeID: 1, quantity: 2, cargoPurpose: "mining" }]);
});
test("survivor return moves real custody to origin, holds it for one hour and releases it once", () => {
  const h = harness(); h.pool.settleTransferPortion(h.portion("dead", 4, "lost"));
  const returned = h.portion("alive", 7, "returned"); h.pool.settleTransferPortion(returned);
  assert.equal(h.pool.available(employer.factionID, 1, 10), 0); h.restart();
  assert.equal(h.pool.releaseTransferPortion({ ...returned, nowMs: 3600099 }).success, false);
  assert.equal(h.pool.releaseTransferPortion({ ...returned, nowMs: 3600100 }).success, true);
  h.restart(); assert.equal(h.pool.releaseTransferPortion({ ...returned, nowMs: 3600200 }).replayed, true);
  assert.equal(h.pool.available(employer.factionID, 1, 10), 7);
  assert.equal(h.pool.available(employer.factionID, 1, 20), 0);
});
for (const stage of ["write", "before", "after"]) for (const action of ["return", "release"]) {
  test(`${action} survives interruption ${stage} and replay without minting`, () => {
    const h = harness(), portion = h.portion("alive", 11, "returned");
    if (action === "release") h.pool.settleTransferPortion(portion);
    h.fail(stage);
    const run = () => action === "return" ? h.pool.settleTransferPortion(portion)
      : h.pool.releaseTransferPortion({ ...portion, nowMs: 3600100 });
    assert.throws(run); h.restart(); run(); h.restart(); run();
    assert.equal(h.pool.available(employer.factionID, 1, 10), action === "release" ? 11 : 0);
  });
}
test("wrong arrival, original quantities, over-accounting and replay collisions cannot refund goods", () => {
  const h = harness(), p = h.portion("alive", 7, "returned");
  assert.throws(() => h.pool.settleTransferPortion({ ...p, arrivedStationID: 20 }), /ARRIVAL_REQUIRED/);
  assert.throws(() => h.pool.settleTransferPortion({ ...p, originalItems: [{ typeID: 1, quantity: 12 }] }), /ORIGINAL_CUSTODY/);
  h.pool.settleTransferPortion(p);
  assert.throws(() => h.pool.settleTransferPortion(h.portion("extra", 5, "delivered")), /EXCEED_ORIGINAL/);
  assert.throws(() => h.pool.settleTransferPortion({ ...p, items: [{ typeID: 1, quantity: 6 }] }), /COLLISION/);
  assert.equal(h.pool.cancelTransfer(trip).success, false);
  assert.equal(h.pool.available(employer.factionID, 1, 10), 0);
});
test("11,000 pending origin returns rotate through at most 64 targeted reads", () => {
  const jobs = {}; for (let i = 0; i < 11000; i++) jobs[i] = { jobID: String(i), status: "return_pending" };
  let reads = 0;
  const recovery = createFreightRecovery({ jobs: () => jobs, job: id => { reads++; return jobs[id]; } });
  const first = recovery.returning(11000), second = recovery.returning(11000);
  assert.equal(first.length, 64); assert.equal(second.length, 64); assert.equal(reads, 128);
  assert.equal(new Set([...first, ...second].map(job => job.jobID)).size, 128);
});

test("ordinary return intents use a bounded index among 11,000 unrelated jobs", () => {
  const jobs = {}, job = { jobID: "held", typeID: 1, quantity: 2, status: "in_transit", sourceStationID: 10,
    carrierCargoByActorID: { a: { status: "carrying", items: [{ typeID: 1, quantity: 2 }] } } };
  jobs.held = job; for (let i = 0; i < 11000; i++) jobs[i] = { jobID: String(i), status: "delivered" };
  let reads = 0, writes = 0;
  const recovery = createFreightRecovery({ jobs: () => jobs, job: id => { reads++; return jobs[id]; }, persist: () => { writes++; } });
  const flight = { currentSystemID: 1 }, group = { id: "cancel", task: { freightJobID: "held" } };
  recovery.cancel(flight, group, 0);
  assert.equal(recovery.returnAtOrigin(flight, group, { stationID: 10, systemID: 1 }, 100), false);
  const before = reads; assert.equal(recovery.returning(1).length, 1); assert.equal(reads - before, 1);
  recovery.returned(job); assert.equal(recovery.returning().length, 0);
  assert.equal(recovery.release({ freightJobID: "held" }, 3600099), false);
  assert.equal(job.status, "returned_held");
  assert.equal(recovery.release({ freightJobID: "held" }, 3600100), false);
  assert.equal(recovery.returning().length, 1);
  recovery.released(job, 3600100); assert.equal(recovery.release({ freightJobID: "held" }, 3600200), true);
  assert.ok(writes >= 5);
});
