"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { waitingPilot, createShipFetchFreightLoss, notifyWaitingPilots } = require("../src/_secondary/shipFetchFreightLoss");
function fixture() {
  const pilot = { actorID: "waiting", factionID: 500001, homeStationID: 10,
    stockGeneration: 2, stockDrawn: false, awaitingStockSinceMs: 1000, doctrineID: "role-fit-v1" };
  const job = { factionLogistics: true, jobID: "freight", factionID: 500001, destinationStationID: 10,
    fetchWaitingPilots: [waitingPilot(pilot)], carrierCargoByActorID: { carrier: { status: "carrying" } } };
  const log = { reads: 0, marks: 0, fences: 0, jobMarks: 0 };
  const ports = { actor: id => { log.reads++; return id === pilot.actorID ? pilot : null; },
    mark: () => log.marks++, checkpoint: () => { log.fences++; return true; } };
  const owner = createShipFetchFreightLoss({ notify: (j, at) => notifyWaitingPilots(j, at, ports), mark: () => log.jobMarks++ });
  return { pilot, job, log, ports, owner };
}
test("only confirmed carrier cargo loss bypasses the wait; delay, cancellation and another casualty do not", () => {
  const f = fixture();
  for (const status of ["in_transit", "cancelled", "lost"]) {
    f.job.status = status;
    assert.equal(f.owner.apply(f.job, 2000), false, "job status alone proves no carrier death");
  }
  assert.equal(f.log.reads, 0);
  f.job.carrierCargoByActorID.carrier.status = "lost";
  assert.equal(f.owner.apply(f.job, 2000), false, "a missing-flight write-off without a confirmed casualty timestamp is not a destroyed load");
  Object.assign(f.job.carrierCargoByActorID.carrier, { status: "lost", lostAtMs: 2100 });
  assert.equal(f.owner.apply(f.job, 2200), true);
  assert.equal(f.pilot.fetchFreightLostAtMs, 2100);
  assert.equal(f.owner.apply(f.job, 2300), false);
  assert.equal(f.log.reads, 1);
  assert.equal(f.log.fences, 1);
  assert.equal(f.job.fetchWaitingPilots, undefined, "completed notification retains no pilot list in job history");
});
test("the job's original pilot generation, wait and destination fence unrelated or already supplied pilots", () => {
  for (const change of [{ stockGeneration: 3 }, { awaitingStockSinceMs: 2000 }, { homeStationID: 20 },
    { factionID: 500002 }, { stockDrawn: true }, { fetch: {} }, { doctrineID: "another-fit" }]) {
    const f = fixture(); Object.assign(f.pilot, change);
    Object.assign(f.job.carrierCargoByActorID.carrier, { status: "lost", lostAtMs: 2100 });
    assert.equal(f.owner.apply(f.job, 2200), true);
    assert.equal(f.pilot.fetchFreightLostAtMs, undefined, JSON.stringify(change));
  }
});
test("a refused population fence keeps the loss pending; cold job reconstruction repeats no freight debit", () => {
  const f = fixture();
  Object.assign(f.job.carrierCargoByActorID.carrier, { status: "lost", lostAtMs: 2100 });
  f.ports.checkpoint = () => false;
  assert.throws(() => f.owner.apply(f.job, 2200), /SHIP_FETCH_FREIGHT_LOSS_CHECKPOINT_PENDING/);
  assert.equal(f.job.fetchLossNotifiedAtMs, undefined);
  const reloaded = JSON.parse(JSON.stringify(f.job));
  f.ports.checkpoint = () => true;
  const again = createShipFetchFreightLoss({ notify: (job, at) => notifyWaitingPilots(job, at, f.ports), mark() {} });
  assert.equal(again.apply(reloaded, 2300), true);
  assert.equal(f.pilot.fetchFreightLostAtMs, 2100);
  assert.deepEqual(reloaded.carrierCargoByActorID, f.job.carrierCargoByActorID);
});
test("freight loss reads only the frozen waiting identities with 5,000 unrelated pilots", () => {
  const f = fixture();
  const pilots = new Proxy({ [f.pilot.actorID]: f.pilot }, {
    ownKeys() { throw Error("POPULATION_ENUMERATED"); },
  });
  for (let i = 0; i < 5000; i++) pilots[`other-${i}`] = {};
  f.ports.actor = id => { f.log.reads++; return pilots[id]; };
  Object.assign(f.job.carrierCargoByActorID.carrier, { status: "lost", lostAtMs: 2100 });
  assert.equal(f.owner.apply(f.job, 2200), true);
  assert.equal(f.log.reads, 1);
});
