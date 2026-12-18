"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionLogistics } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");

// #272: staged freight settlement against a model of the two journals. Every
// save is queued; the test journals one table at a time, in both orders, and
// after every journal event takes the durable image as a crash point. A
// restart from any of them must settle each job exactly once and conserve
// stock: a durable stock settlement always has its durable receipt, and a
// durable completion always has its durable stock settlement.

const [mining] = EMPLOYERS;
const JOBS = 3, QUANTITY = 5, SOURCE = 10, DESTINATION = 30;
const clone = value => structuredClone(value);
const hash = value => require("node:crypto").createHash("sha256").update(String(value)).digest("hex");

function world(image = null) {
  const rows = new Map(image ? clone([...image.rows]) : []);
  const state = { jobs: image ? clone(image.jobs) : {}, metrics: {} };
  const journal = { npc: { epoch: 0, image: clone(state.jobs) }, stock: { epoch: 0, image: clone([...rows]) } };
  let deferring = false, owed = false;
  const durable = () => ({ jobs: clone(journal.npc.image), rows: clone(journal.stock.image) });
  const flushStock = () => { if (deferring) { owed = true; return; } journal.stock.image = clone([...rows]); journal.stock.epoch++; };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return clone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), clone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, clone(value)); return true; },
    remove: id => rows.delete(id), flush: flushStock,
    active: () => true, stations: () => [], authorize: () => true, authorizeTransport: () => true,
  });
  let stagedJobs = null; // the cache image a queued npc save will journal
  const queue = { npc: false, stock: false };
  const ledger = {
    factionResources: pool, factionAccess: { active: () => true },
    stageFences(run) {
      deferring = true; owed = false;
      let value;
      try { value = run(); } finally { deferring = false; }
      if (!owed) return { value, staged: { success: true } };
      queue.stock = true;
      return { value, staged: { pending: true, table: "stock", epoch: journal.stock.epoch } };
    },
    isStockStagedDurable: staged => staged.pending !== true ? staged.success === true : journal.stock.epoch > staged.epoch,
  };
  const services = {
    catalog: {}, routePlanner: {}, getLedger: () => ledger, getState: () => state,
    persist: () => { journal.npc.image = clone(state.jobs); journal.npc.epoch++; return true; },
    stagePersist: () => { stagedJobs = clone(state.jobs); queue.npc = true;
      return { pending: true, success: false, table: "npc", epoch: journal.npc.epoch }; },
    isStaged: staged => staged.pending !== true ? staged.success === true : journal.npc.epoch > staged.epoch,
    stagingEnabled: () => true, markJob() {}, markFlight() {},
    completeJob: (job, _flight, status) => { job.status = status; },
    reportFailure: (stage, item, error) => assert.fail(`${stage} ${item?.jobID || item}: ${error.message}`),
  };
  // Journal one queued table: the image is the cache as of that handoff.
  function journalTable(table) {
    if (!queue[table]) return false;
    queue[table] = false;
    if (table === "npc") { journal.npc.image = clone(stagedJobs); journal.npc.epoch++; }
    else { journal.stock.image = clone([...rows]); journal.stock.epoch++; }
    return true;
  }
  const available = () => ({ source: pool.available(mining.factionID, 1, SOURCE),
    destination: pool.available(mining.factionID, 1, DESTINATION) });
  return { rows, state, pool, services, journalTable, durable, available,
    logistics: createFactionLogistics(services) };
}

function seeded() {
  const w = world();
  w.pool.credit({ corporationID: mining.corporationID, stationID: SOURCE, token: "deposit",
    items: [{ typeID: 1, quantity: JOBS * QUANTITY }], nowMs: 1 });
  for (let i = 0; i < JOBS; i++) {
    const jobID = `crash-job-${i}`;
    w.pool.transfer({ corporationID: mining.corporationID, stationID: SOURCE, destinationStationID: DESTINATION,
      token: jobID, items: [{ typeID: 1, quantity: QUANTITY }], authority: "outpost-logistics", nowMs: 2 });
    w.state.jobs[jobID] = { jobID, kind: "outpost_freight", factionLogistics: true, corporationID: mining.corporationID,
      factionID: mining.factionID, sourceStationID: SOURCE, destinationStationID: DESTINATION, typeID: 1,
      quantity: QUANTITY, status: "delivery_pending", sourceReservationStatus: "applied" };
  }
  w.services.persist();
  return world(w.durable());
}

function settledInImage(image, jobID) {
  const op = image.rows.find(([key]) => key.startsWith("/factionCustodyByID/") && key.endsWith(`:${hash(jobID)}`));
  return op ? op[1].status : null;
}

async function crashImages(order) {
  const w = seeded();
  const images = [w.durable()];
  const pass = w.logistics.reconcileStaged({ flights: {} }, 50, { pollMs: 1 });
  for (let step = 0; step < 200; step++) {
    await new Promise(resolve => setImmediate(resolve));
    for (const table of order) if (w.journalTable(table)) images.push(w.durable());
    if (Object.values(w.state.jobs).every(job => job.factionSettledAtMs) && !w.journalTable("npc")) break;
  }
  await pass;
  w.journalTable("stock"); w.journalTable("npc"); images.push(w.durable());
  assert.deepEqual(w.available(), { source: 0, destination: JOBS * QUANTITY }, "the uncrashed run settles everything once");
  return images;
}

for (const order of [["npc", "stock"], ["stock", "npc"]]) {
  test(`a crash at any journal point replays settlement exactly once (${order.join(" then ")})`, async () => {
    const images = await crashImages(order);
    assert.ok(images.length >= 4, `crash points: ${images.length}`);
    for (const [index, image] of images.entries()) {
      for (const job of Object.values(image.jobs)) {
        const op = settledInImage(image, job.jobID);
        // Journal-before-act on disk, in both directions.
        if (op === "delivered") assert.ok(["delivery_pending", "delivered"].includes(job.status), `${index}: receipt before stock`);
        if (job.status === "delivered") assert.equal(op, "delivered", `${index} ${job.jobID}: completion only after its stock`);
      }
      // Restart: a fresh logistics instance (no staged records) on the durable image.
      const restarted = world(image);
      restarted.logistics.reconcile({ flights: {} }, 99);
      for (const job of Object.values(restarted.state.jobs)) assert.equal(job.status, "delivered", `${index} ${job.jobID}`);
      assert.deepEqual(restarted.available(), { source: 0, destination: JOBS * QUANTITY },
        `crash point ${index}: stock conserved and credited exactly once`);
    }
  });
}
