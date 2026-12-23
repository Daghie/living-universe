"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningRefits } = require("../src/_secondary/multiRoleMiningRefits");
const { recordMiningRefitNeed, createMiningRefitRequests } = require("../src/_secondary/miningRefitRequests");

function fixture() {
  const actors = Object.fromEntries(["a", "b"].map(id => [id, { actorID: id, role: "miner", flightID: "wing",
    corporationID: 42, factionID: 1, homeStationID: 100, stockLocationStationID: 100, stockDrawn: true,
    stockReservationID: `${id}:0:old`, shipTypeID: 10, doctrineID: "old", profileID: "old",
    miningFits: { ore: { shipTypeID: 10, doctrineID: "ore", profileID: "ore" }, ice: { shipTypeID: 10, doctrineID: "ice", profileID: "ice" } } }]));
  const flight = { flightID: "wing", family: "miner", phase: "docked", actorIDs: ["a", "b"] };
  const living = { actors, flights: { wing: flight } }, state = { replacementDemands: {}, jobs: {} };
  const quantities = new Map([["1:100:102", 1]]), credits = new Map(), issues = new Map();
  let durable = structuredClone(state), refused = false, route = true, creditInterrupted = false, marks = 0, registrationCalls = 0, balanceReads = 0, fitResolutions = 0;
  const resolveFit = actor => { fitResolutions++; return { shipTypeID: 10, items: [ { typeID: 10, quantity: 1 }, { typeID: 30, quantity: 1 },
    { typeID: actor.doctrineID === "old" ? 101 : actor.doctrineID === "ice" ? 103 : 102, quantity: 2 },
    { typeID: 600, quantity: 1 }, { typeID: 700, quantity: 20 } ] }; };
  for (const actor of Object.values(actors)) issues.set(actor.stockReservationID, { status: "issued", actorID: actor.actorID,
    shipTypeID: 10, stationID: 100, items: resolveFit(actor).items });
  const pool = { available: (f, t, s) => quantities.get(`${f}:${s}:${t}`) || 0,
    listBalances: () => { balanceReads++; return [...quantities].map(([id, available]) => { const [factionID, stationID, typeID] = id.split(":").map(Number); return { factionID, stationID, typeID, available }; }); },
    getOperation: (_c, token) => issues.get(token),
  };
  const ledger = { factionResources: pool, factionAccess: { active: () => true }, deployments: { getIssue: (_c, token) => issues.get(token) } };
  const persist = () => { if (refused) throw Error("checkpoint refused"); durable = structuredClone(state); return true; };
  const register = ({ victims, nowMs }) => {
    registrationCalls++;
    return victims.map(victim => {
      const old = Object.values(state.replacementDemands).find(row => row.encounterID === victim.miningRefit.requestID);
      if (old) return old.demandID;
      const demandID = `request-${Object.keys(state.replacementDemands).length + 1}`;
      state.replacementDemands[demandID] = { demandID, encounterID: victim.miningRefit.requestID,
        actorID: victim.actorID, corporationID: 42, factionID: 1, stationID: victim.homeStationID,
        shipTypeID: 10, replacementKind: "rearm", miningRefit: victim.miningRefit, status: "pending", createdAtMs: nowMs,
        requirements: victim.deploymentItems.map(item => ({ ...item, unitValueISK: 10, kind: "fitting" })), fulfilledQuantities: {} };
      return demandID;
    });
  };
  const credit = demand => {
    const items = demand.requirements.map(({ typeID, quantity }) => ({ typeID, quantity }));
    if (credits.has(demand.demandID)) assert.deepEqual(items, credits.get(demand.demandID), "replay preserves the frozen custody bill");
    else {
      credits.set(demand.demandID, items);
      for (const item of items) { const id = `1:100:${item.typeID}`; quantities.set(id, (quantities.get(id) || 0) + item.quantity); }
    }
    if (creditInterrupted) { creditInterrupted = false; throw Error("credit interrupted after stock commit"); }
    demand.stockCreditedAtMs = 1; return true;
  };
  const deps = { state: () => state, ledger: () => ledger, employer: id => id === 42 ? { factionID: 1 } : null,
    resolveFit, isModule: id => [30, 101, 102, 103].includes(id), requirements: () => [],
    requirement: typeID => ({ typeID, unitValueISK: 10, kind: "fitting" }),
    reachable: () => route, register, credit, mark: () => { marks++; }, persist, notify() {},
    reserveDepth: require("../src/space/npc/ambientTraffic/livingFactionLogistics").configuredReserveDepth };
  let requests = createMiningRefitRequests(deps);
  const refits = createMiningRefits({ ledger: () => ledger, resolveFit, actors: f => f.actorIDs.map(id => actors[id]),
    berth: () => 100, healthy: () => true, holdUnits: () => 0,
    noteMissing: (rows, station, family, now) => recordMiningRefitNeed(rows, station, family, () => { marks++; }, now) });
  return { actors, living, flight, state, pool, ledger, quantities, issues, refits, get requests() { return requests; },
    review: now => requests.review(living, now), note: () => {
      recordMiningRefitNeed(Object.values(actors).map(actor => ({ actor, next: { doctrineID: "ore" }, changed: true })), 100, "ore", () => {}, 100);
    }, restart() { Object.assign(state, structuredClone(durable)); requests = createMiningRefitRequests(deps); },
    get registrationCalls() { return registrationCalls; }, get balanceReads() { return balanceReads; },
    get fitResolutions() { return fitResolutions; },
    set refused(value) { refused = value; }, set route(value) { route = value; },
    set creditInterrupted(value) { creditInterrupted = value; }, credit };
}
const pending = f => Object.values(f.state.replacementDemands).filter(row => row.status === "pending");

test("a real failed refit records its intended fit and raises one request per ship for actual missing quantities", async () => {
  const f = fixture();
  assert.equal(f.refits.refitWing(f.flight, "ore", 100).errorMsg, "MINING_ORE_FIT_NOT_IN_STOCK");
  await f.review(100);
  assert.deepEqual(pending(f).map(row => [row.actorID, row.requirements.map(item => [item.typeID, item.quantity])]), [["a", [[102, 1]]], ["b", [[102, 2]]]]);
  assert.ok(pending(f).every(row => row.replacementKind === "rearm" && row.requirements.every(item => item.typeID !== 10)), "no hull, charge or drone request");
  assert.equal(f.refits.refitWing(f.flight, "ore", 101).success, false);
  await f.review(60_100); f.restart(); await f.review(60_101);
  assert.equal(pending(f).length, 2); assert.equal(f.registrationCalls, 1, "one batch, no duplicate after a pulse, retry or restart");
  f.quantities.set("1:100:102", 4);
  await f.review(120_101);
  assert.equal(pending(f).length, 0, "delivery closes the requests");
  assert.equal(f.refits.check(Object.values(f.actors), 100, "ore").success, true);
});

test("101 FA-3: the refit review protects the same spare fits that freight keeps, at any reserve depth", async () => {
  const config = require("../src/config"), saved = config.livingUniverseCorporationStockReserveDepth;
  const { buildTargets } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
  const [employer] = require("../src/services/corporation/empireEmployers").EMPLOYERS;
  try {
    for (const depth of [0, 2, 5]) for (const mining of [false, true]) for (const stockDrawn of [true, false]) {
      config.livingUniverseCorporationStockReserveDepth = depth;
      const label = `depth ${depth}, ${mining ? "mining" : "other"} pilot ${stockDrawn ? "with" : "without"} a ship`;
      const f = fixture(); f.note();
      const remote = { ...structuredClone(f.actors.a), actorID: "remote", homeStationID: 200, stockDrawn,
        doctrineID: "ore", profileID: "ore", stockReservationID: "remote:0:ore" };
      delete remote.miningRefitNeed;
      if (!mining) delete remote.miningFits;
      f.actors.remote = remote;
      if (stockDrawn) f.issues.set("remote:0:ore", { status: "issued", actorID: "remote", shipTypeID: 10,
        stationID: 200, items: [{ typeID: 102, quantity: 2 }] });
      const freight = buildTargets({ state: { jobs: {} }, livingState: { actors: {
        remote: { ...remote, corporationID: employer.corporationID } }, flights: {} },
        pool: { listBalances: () => [], available: () => 0, getOperation: f.pool.getOperation },
        access: { authorizeTransport: () => true, stations: () => [] }, catalog: {}, requirements: [],
        resolveFit: actor => ({ items: [{ typeID: actor.doctrineID === "ore" ? 102 : 103, quantity: 2 }] }) });
      const keep = freight.get(`${employer.factionID}:200:102`)?.quantity || 0;
      assert.equal(keep, 2 * (depth + (stockDrawn ? 0 : 1)), `freight keep, ${label}`);
      // One module more than freight keeps at 200, so exactly one of the three
      // the wing still misses can come from there.
      f.quantities.set("1:200:102", keep + 1);
      await f.review(100);
      const requested = pending(f).flatMap(row => row.requirements).reduce((sum, item) => sum + item.quantity, 0);
      assert.equal(requested, 2, `refit protection, ${label}`);
    }
  } finally { config.livingUniverseCorporationStockReserveDepth = saved; }
});

test("missing-only requests protect shared pre-existing local modules and wait for a verified review after restart", async () => {
  const f = fixture(); f.note(); await f.review(100);
  for (const demand of pending(f)) assert.equal(f.requests.availableForDemand(demand, 102, 1), 0,
    "the module counted towards the fit cannot fulfil its own missing-only bill");
  assert.equal(f.requests.availableForDemand({ corporationID: 42, stationID: 100 }, 102, 1), 1,
    "ordinary lost-ship requests retain normal access");
  f.restart();
  const demand = pending(f)[0];
  assert.equal(f.requests.availableForDemand(demand, 102, 4), 0, "a cold view cannot stage stock before rebuilding its claims");
  await f.review(101);
  assert.equal(f.requests.availableForDemand(demand, 102, 4), 3, "new deliveries can stage beyond the one genuinely pre-existing module");
  assert.equal(f.registrationCalls, 1);
});

test("reachable surplus and real inbound custody belong to hauling; protected or unreachable stock does not", async () => {
  const reachable = fixture(); reachable.note(); reachable.quantities.set("1:200:102", 3);
  await reachable.review(100); assert.equal(pending(reachable).length, 0);
  const unreachable = fixture(); unreachable.note(); unreachable.quantities.set("1:200:102", 3); unreachable.route = false;
  await unreachable.review(100); assert.equal(pending(unreachable).length, 2);
  const inbound = fixture(); inbound.note();
  inbound.state.jobs.trip = { jobID: "trip", corporationID: 42, factionID: 1, destinationStationID: 100, typeID: 102, status: "in_transit", factionLogistics: true };
  inbound.issues.set("trip", { status: "in-transit", items: [{ typeID: 102, quantity: 3 }] });
  await inbound.review(100); assert.equal(pending(inbound).length, 0);
  const protectedStock = fixture(); protectedStock.note(); protectedStock.quantities.set("1:200:102", 4);
  protectedStock.actors.remote = { ...structuredClone(protectedStock.actors.a), actorID: "remote", homeStationID: 200,
    doctrineID: "ore", profileID: "ore", miningFits: null, stockReservationID: "remote:0:ore" };
  protectedStock.issues.set("remote:0:ore", { status: "issued", shipTypeID: 10, items: [{ typeID: 102, quantity: 2 }] });
  await protectedStock.review(100); assert.equal(pending(protectedStock).length, 2, "two remote spare fits cannot be promised to the wing");
});

test("a refused request checkpoint resumes without duplication and a retired pilot releases only staged goods", async () => {
  const f = fixture(); f.note(); f.refused = true;
  await assert.rejects(f.review(100), /checkpoint refused/);
  assert.equal(pending(f).length, 2);
  f.refused = false; await f.review(101); f.restart();
  assert.equal(pending(f).length, 2);
  const demand = pending(f)[0]; demand.fulfilledQuantities[102] = 1;
  f.actors.a.retirementOperationID = "retire";
  await f.review(60_102);
  assert.equal(demand.status, "cancelled"); assert.equal(f.quantities.get("1:100:102"), 2, "one genuine staged module returns once");
  f.restart(); await f.review(60_103);
  assert.equal(f.quantities.get("1:100:102"), 2);
});

test("a fit change closes the previous missing set and requests the new validated set once", async () => {
  const f = fixture(); f.note(); await f.review(100);
  f.actors.a.miningFits.ore = f.actors.a.miningFits.ice;
  await f.review(60_100);
  assert.equal(pending(f).length, 2);
  const changed = pending(f).find(row => row.actorID === "a");
  assert.deepEqual(changed.requirements.map(item => [item.typeID, item.quantity]), [[103, 2]]);
  f.restart(); await f.review(60_101); assert.equal(pending(f).filter(row => row.actorID === "a").length, 1);
});

test("an interrupted staged return restarts with the smaller frozen bill and credits no module twice", async () => {
  const f = fixture(); f.note(); await f.review(100);
  const demand = pending(f).find(row => row.actorID === "b");
  demand.fulfilledQuantities[102] = 1;
  f.actors.b.retirementOperationID = "retire"; f.creditInterrupted = true;
  await assert.rejects(f.review(60_100), /credit interrupted after stock commit/);
  assert.equal(f.quantities.get("1:100:102"), 2);
  f.restart(); await f.review(60_101);
  const closed = Object.values(f.state.replacementDemands).find(row => row.actorID === "b");
  assert.equal(closed.status, "cancelled");
  assert.deepEqual(closed.requirements.map(item => [item.typeID, item.quantity]), [[102, 1]]);
  assert.equal(f.quantities.get("1:100:102"), 2);
});

test("an unchanged doctrine can expand its genuinely absent set without opening a second request", async () => {
  const f = fixture(); f.note(); await f.review(100);
  const demand = pending(f).find(row => row.actorID === "a");
  f.issues.get(f.actors.a.stockReservationID).items = f.issues.get(f.actors.a.stockReservationID).items.filter(item => item.typeID !== 30);
  await f.review(60_100);
  assert.equal(pending(f).filter(row => row.actorID === "a").length, 1);
  assert.deepEqual(demand.requirements.map(item => [item.typeID, item.quantity]), [[30, 1], [102, 1]]);
  f.restart(); await f.review(60_101);
  assert.equal(f.registrationCalls, 1);
});

test("a 5,000-pilot review shares one balance view and repeated ticks do no review work", async () => {
  const f = fixture(); f.note();
  for (let i = 0; i < 4998; i++) f.actors[`civilian-${i}`] = { actorID: `civilian-${i}`, role: "civilian", corporationID: 99 };
  const reviewed = await f.review(100);
  assert.equal(reviewed.actorsRead, 5000); assert.equal(reviewed.fits, 2);
  assert.equal(reviewed.requestsRead, 0); assert.equal(f.balanceReads, 1);
  for (let i = 0; i < 10; i++) assert.deepEqual(await f.review(101 + i), { waiting: true });
  assert.equal(f.balanceReads, 1); assert.equal(f.registrationCalls, 1);
  const next = await f.review(60_100);
  assert.equal(next.requestsRead, 2); assert.equal(f.balanceReads, 2); assert.equal(f.registrationCalls, 1);
});

test("5,000 pilots share native fit lookups only within a review; changed skills are validated separately", async () => {
  const f = fixture(); f.note();
  for (let i = 0; i < 4998; i++) {
    const actor = { ...structuredClone(f.actors.a), actorID: `miner-${i}` };
    delete actor.miningRefitNeed;
    f.actors[actor.actorID] = actor;
  }
  const before = f.fitResolutions;
  const first = await f.review(100);
  assert.equal(first.actorsRead, 5000);
  assert.equal(f.fitResolutions - before, 2, "the same ore and ice fits are resolved once, including their protected spares");
  assert.deepEqual(pending(f).map(row => [row.actorID, row.requirements[0].quantity]), [["a", 1], ["b", 2]]);
  f.actors.a.pilotSkills = [{ typeID: 901, level: 1 }];
  f.actors.b.pilotSkills = [{ typeID: 901, level: 2 }];
  const changed = f.fitResolutions;
  await f.review(60_100);
  assert.equal(f.fitResolutions - changed, 6, "changed skills have separate ore and ice validation; unchanged peers are still shared");
  const next = f.fitResolutions;
  await f.review(120_100);
  assert.equal(f.fitResolutions - next, 6, "nothing survives into a new review");
  assert.equal(f.registrationCalls, 1);
});
