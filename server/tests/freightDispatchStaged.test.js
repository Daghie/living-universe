"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionLogistics } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");

// #272: faction freight dispatch saved each new job's receipt, fenced its stock
// reservation and saved it again as in transit, all on the game thread. The
// staged dispatch queues each save and waits for it off the tick thread. Two
// journals are modelled (economy rows, stock rows); the test journals one at a
// time, in both orders, and takes every durable image as a crash point. On disk
// a stock reservation always has its receipt, and an in-transit job always has
// its reservation; a restart resumes a "reserving" job exactly once.

const [mining, industry, defence] = EMPLOYERS;
const nowMs = 100 * 3600000;
const clone = value => structuredClone(value);

function world(image = null) {
  const rows = new Map(image ? clone(image.rows) : []);
  const state = { jobs: image ? clone(image.jobs) : {}, metrics: {} };
  const livingState = { actors: { "haul-pilot": { actorID: "haul-pilot", role: "hauler" } }, flights: {
    haul: { flightID: "haul", homeCorporationID: industry.corporationID, family: "hauler", phase: "docked", stationID: 10, actorIDs: ["haul-pilot"] },
  } };
  const journal = { npc: { epoch: 0, image: clone(state.jobs) }, stock: { epoch: 0, image: clone([...rows]) } };
  const queue = { npc: false, stock: false };
  let deferring = false, owed = false, stagedJobs = null;
  const counts = { persist: 0, stage: 0 };
  const durable = () => ({ jobs: clone(journal.npc.image), rows: clone(journal.stock.image) });
  const access = { active: () => true, stations: () => [],
    authorize: (employer, stationID) => employer.factionID === mining.factionID && [10, 20, 30, 40].includes(stationID),
    authorizeTransport: (employer, stationID) => employer.factionID === mining.factionID && [10, 20, 30, 40].includes(stationID) };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return clone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), clone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, clone(value)); return true; },
    remove: id => rows.delete(id), ...access,
    flush: () => { if (deferring) { owed = true; return; } journal.stock.image = clone([...rows]); journal.stock.epoch++; },
  });
  const ledger = { factionResources: pool, factionAccess: access,
    stageFences(run) {
      deferring = true; owed = false;
      let value;
      try { value = run(); } finally { deferring = false; }
      if (!owed) return { value, staged: { success: true } };
      queue.stock = true;
      return { value, staged: { pending: true, epoch: journal.stock.epoch } };
    },
    isStockStagedDurable: staged => staged.pending !== true ? staged.success === true : journal.stock.epoch > staged.epoch,
  };
  const catalog = { PROCUREMENT_INPUT_GOODS: [], getTargetQuantity: () => 100,
    getStation: stationID => ({ stationID, systemID: stationID }),
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }),
    getGood: typeID => ({ typeID, name: `fixture-${typeID}`, priceAnchor: 1, volume: 1, shipmentQuantity: 100 }) };
  const routePlanner = {
    buildRouteSpec: (source, destination) => ({ routeID: `${source.stationID}-${destination.stationID}`,
      endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }),
    getEstimatedTravelMinutes: () => 5,
    chooseForFlight: (_flight, stationID, opportunities) => {
      const best = opportunities.find(row => row.sourceStation.stationID === stationID);
      return best ? { ...best, quantity: Math.min(5, best.sourceAvailable, best.destinationNeeded),
        cargoVolume: 5, capacityM3: 5, capacityUtilization: 1, logisticsProfile: { logisticsClass: "bulk" } } : null;
    },
    chooseRepositionForFlight: () => null,
  };
  let serial = 0;
  const services = { catalog, routePlanner, getLedger: () => ledger, getState: () => state,
    persist: () => { counts.persist++; journal.npc.image = clone(state.jobs); journal.npc.epoch++; return true; },
    stagePersist: () => { counts.stage++; stagedJobs = clone(state.jobs); queue.npc = true;
      return { pending: true, success: false, epoch: journal.npc.epoch }; },
    isStaged: staged => staged.pending !== true ? staged.success === true : journal.npc.epoch > staged.epoch,
    stagingEnabled: () => true, markJob() {}, markFlight() {},
    getDockedStationID: flight => flight.stationID, getFlightLogisticsProfile: () => ({}),
    assignRoute: () => true, startReposition: () => false,
    completeJob: (job, flight, status) => { job.status = status; if (flight) flight.freightJobID = null; },
    allocateJobID: () => `dispatch-job-${++serial}`, getMaxActiveJobs: () => 10, getMaxJobsPerPulse: () => 2,
    requirements: () => [{ corporationID: defence.corporationID, stationID: 30, typeID: 1, remainingQuantity: 5 }],
    reportFailure: (stage, item, error) => assert.fail(`${stage}: ${error.message}`),
  };
  function journalTable(table) {
    if (!queue[table]) return false;
    queue[table] = false;
    if (table === "npc") { journal.npc.image = clone(stagedJobs); journal.npc.epoch++; }
    else { journal.stock.image = clone([...rows]); journal.stock.epoch++; }
    return true;
  }
  const source = () => pool.available(mining.factionID, 1, 10);
  return { pool, state, livingState, services, counts, durable, journalTable, source,
    logistics: createFactionLogistics(services) };
}

function seeded() {
  const w = world();
  w.pool.credit({ corporationID: mining.corporationID, stationID: 10, token: "deposit", items: [{ typeID: 1, quantity: 10 }] });
  return world(w.durable());
}

const hash = value => require("node:crypto").createHash("sha256").update(String(value)).digest("hex");
const reservation = (image, jobID) => image.rows.find(([key]) => key.startsWith("/factionCustodyByID/") &&
  key.endsWith(`:${hash(jobID)}`))?.[1]?.status || null;

for (const order of [["npc", "stock"], ["stock", "npc"]]) {
  test(`staged dispatch keeps receipt, reservation and in-transit in order at every journal point (${order.join(" then ")})`, async () => {
    const w = seeded();
    const images = [w.durable()];
    w.services.stageWait = { maxWaitMs: 5_000, pollMs: 1 };
    let done = false;
    const pass = w.logistics.plan(w.livingState, nowMs, null).finally(() => { done = true; });
    while (!done) {
      await new Promise(resolve => setTimeout(resolve, 3));
      for (const table of order) if (w.journalTable(table)) images.push(w.durable());
    }
    assert.equal(await pass, 1);
    w.journalTable("npc"); images.push(w.durable());
    const job = Object.values(w.state.jobs)[0];
    assert.equal(job.status, "in_transit");
    assert.equal(w.source(), 5, "five units left with the hauler, once");
    assert.equal(w.counts.persist, 0, "no synchronous checkpoint during dispatch");
    assert.equal(w.counts.stage, 2, "receipt and in-transit, each staged once");
    assert.equal(w.logistics.dispatchWork.timedOut, 0);
    assert.ok(images.length >= 4, `crash points: ${images.length}`);
    for (const [index, image] of images.entries()) {
      const saved = image.jobs[job.jobID];
      const held = reservation(image, job.jobID);
      if (held) assert.ok(saved, `${index}: a reservation always has its durable receipt`);
      if (saved?.status === "in_transit") assert.equal(held, "in-transit", `${index}: in transit only after its reservation`);
      // Restart on the durable image: a fresh instance resumes a reserving job.
      const restarted = world(image);
      restarted.logistics.reconcile(restarted.livingState, nowMs + 1);
      const resumed = restarted.state.jobs[job.jobID];
      if (!resumed) { assert.equal(restarted.source(), 10, `${index}: no receipt, no stock moved`); continue; }
      assert.equal(resumed.status, "in_transit", `${index}`);
      assert.equal(restarted.source(), 5, `crash point ${index}: reserved exactly once`);
    }
  });
}

test("a dispatch whose receipt is never journaled leaves the job reserving for the next pulse", async () => {
  const w = seeded();
  w.services.stageWait = { maxWaitMs: 50, pollMs: 5 };
  // Nothing is ever journaled: the bounded wait gives up off the tick thread.
  await w.logistics.plan(w.livingState, nowMs, null);
  const job = Object.values(w.state.jobs)[0];
  assert.ok(job);
  assert.equal(job.status, "reserving");
  assert.equal(w.source(), 10, "no stock reserved before the receipt is durable");
  assert.equal(w.logistics.dispatchWork.timedOut, 1);
  assert.equal(w.counts.persist, 0);
  // The existing recovery resumes it once the journal has it.
  w.journalTable("npc");
  w.logistics.reconcile(w.livingState, nowMs + 1);
  assert.equal(job.status, "in_transit");
  assert.equal(w.source(), 5);
});
