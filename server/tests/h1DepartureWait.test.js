"use strict";

// H-1 (R32 14:55 / 15:02 / 15:05): the departure readers never pay a game-thread settle fence while a staged stock mark is owed.
// 'wait' = retry next pass: never grounds / releases / drops / ends a fight / re-plans, never read as 'yes'.
// Real stock ledger + real deployment supply over a fake repo; protection and conflict run their real modules. The runtime
// wiring (livingUniverseRuntime sites) is source-pinned. Rows are written so they are RED on 3034493c8 on their own asserts:
// `decide` falls back to what the sites did there (canDepart), `stateOf` to the boolean adapter.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
const persistence = require("../src/_secondary/persistencePending");

const AT = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
const FIT = [{ typeID: 587, quantity: 1 }];
const actor = { actorID: "A1", corporationID: 5, stockReservationID: "tok", stockDrawn: true, shipTypeID: 587, droneBay: null };

function fakeRepo() {
  let epoch = 0, busy = false, pendingSettle = false;
  const calls = { sync: 0, async: 0, syncOptions: [] };
  return {
    calls,
    ensureTable: () => ({ success: true }),
    read: () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND" }),
    write: () => ({ success: true }),
    remove: () => ({ success: true }),
    flushTableSync(_table, options) {
      calls.sync += 1; calls.syncOptions.push(options);
      if (pendingSettle) return { success: false, pending: true, busy: true, timedOut: true, errorMsg: "SYNC_WAIT_BUDGET" };
      epoch += 1; busy = false; return { success: true };
    },
    getTableJournalEpoch: () => epoch,
    isDurableFenceQueueEnabled: () => true,
    flushTableAsync() {
      calls.async += 1;
      if (busy) return { success: true, blocked: true, flushed: false };
      epoch += 1; return { success: true, flushed: true, handedOff: true };
    },
    setBusy(value) { busy = value; },
    setPendingSettle(value) { pendingSettle = value; },
    release() { busy = false; pendingSettle = false; epoch += 1; },
  };
}

function world() {
  const repo = fakeRepo();
  const clock = { now: 1000 };
  const warns = [];
  const ledger = createCorporationStockLedger({ repo, now: () => clock.now, logger: { info() {}, error() {}, warn: l => warns.push(l) } });
  const issue = { status: "issued", actorID: "A1", shipTypeID: 587, stationID: 60001, items: FIT };
  const reads = { getIssue: 0 };
  const deployments = new Proxy(ledger.deployments || {}, { get: (t, k) => k === "getIssue" ? () => { reads.getIssue += 1; return issue; } : t[k] });
  const wrapped = Object.create(ledger, { deployments: { value: deployments } });
  const supply = createDeploymentSupply({ getLedger: () => wrapped, npcData: {}, getReserveDepth: () => 0, markActorDirty() {},
    getSkillTier: () => 1, requestSupply() {}, trace: { event() {}, note() {}, line() {} }, resolveFit: () => ({ items: FIT }) });
  // What a migrated site calls; on 3034493c8 it is the old boolean canDepart (the RED rows).
  const decide = actors => (supply.departureNow ? supply.departureNow(actors) : (supply.canDepart(actors) ? "yes" : "no"));
  const owe = () => { repo.setBusy(true); ledger.boundedStage("stock.faction", () => { ledger.fenceStock(); return 1; }); assert.ok(ledger.stockOwedMark()); };
  return { repo, clock, warns, ledger, supply, decide, reads, owe };
}

test("H1-a: with a mark owed no departure read pays a synchronous fence (decider, pass, reader), 3 passes", () => {
  const w = world(); w.owe();
  const syncBefore = w.repo.calls.sync;
  for (let pass = 0; pass < 3; pass++) {
    assert.equal(w.decide([actor]), "wait", "wait while owed");
    const pass1 = w.supply.createDepartureStatePass ? w.supply.createDepartureStatePass() : actors => (w.supply.createDeparturePass()(actors) ? "yes" : "no");
    assert.equal(pass1([actor]), "wait");
    assert.equal(pass1([actor]), "wait");
    assert.equal((w.supply.departureCached || w.supply.canDepart)([actor]), true, "a reader reads the cache");
  }
  assert.equal(w.repo.calls.sync, syncBefore, "0 flushTableSync while owed");
  assert.equal(w.ledger.custodyCounters().settleFences, 0, "settleFences stays 0");
  assert.ok(w.ledger.custodyCounters().departureWaits >= 3, "departureWaits counted");
});

test("H1-b: 'wait' decides nothing on an un-saved issue (no read), and the same decision follows once the mark clears", () => {
  const w = world(); w.owe();
  const readsBefore = w.reads.getIssue;
  for (let pass = 0; pass < 3; pass++) assert.equal(w.decide([actor]), "wait");
  assert.equal(w.reads.getIssue, readsBefore, "an un-saved issue is never read as yes or no");
  w.repo.release();
  assert.equal(w.decide([actor]), "yes", "issued hull departs as before");
  assert.equal(w.decide([{ ...actor, stockDrawn: false }]), "no", "a real no is still no");
});

test("H1-c bite: 'wait' mapped to 'no' or to 'yes' is caught by the rows above", () => {
  const w = world(); w.owe();
  const asNo = actors => (w.decide(actors) === "wait" ? "no" : w.decide(actors));
  const asYes = actors => (w.decide(actors) === "wait" ? "yes" : w.decide(actors));
  assert.notEqual(asNo([actor]), "wait", "wait->no is distinguishable (H1-b row fails: it would ground)");
  assert.notEqual(asYes([actor]), "wait", "wait->yes is distinguishable (H1-b row fails: it would depart un-saved)");
  assert.equal(w.decide([actor]), "wait");
});

test("H1-d: EVEJS_STOCK_DEPARTURE_WAIT=0 -> canDepart everywhere (one settle fence, yes/no only)", () => {
  const w = world(); w.owe();
  process.env.EVEJS_STOCK_DEPARTURE_WAIT = "0";
  try {
    if (!w.supply.departureNow) return assert.fail("departureNow missing");
    const syncBefore = w.repo.calls.sync;
    assert.equal(w.supply.departureNow([actor]), "yes");
    assert.equal(w.repo.calls.sync, syncBefore + 1, "the old settle fence");
    assert.equal(w.ledger.custodyCounters().settleFences, 1);
  } finally { delete process.env.EVEJS_STOCK_DEPARTURE_WAIT; }
});

test("H1-f: at the 15 s owed-mark cap ONE bounded 250 ms settle replaces the full fence", () => {
  const w = world(); w.owe();
  w.clock.now += 16_000; // past the age cap; the settle is answered (pending cleared)
  const syncBefore = w.repo.calls.sync; // worker stays busy: the handoff is pending, so the bounded settle is the sync call
  assert.equal(w.decide([actor]), "yes", "settle succeeded -> decides as before");
  assert.equal(w.repo.calls.sync, syncBefore + 1, "exactly one settle");
  const options = w.repo.calls.syncOptions.at(-1);
  assert.ok(options && options.syncWaitMs > 0 && options.syncWaitMs <= 250, `bounded: ${JSON.stringify(options)}`);
  assert.equal(options.caller, "stock.custody:departure-escape");
  assert.equal(w.ledger.custodyCounters().ageSync, 1);
});

test("H1-f: escape settle still pending -> 'wait' per flight until the epoch moves, no cache decision, one WARN, no second settle", () => {
  const w = world(); w.owe();
  w.clock.now += 16_000;
  w.repo.setPendingSettle(true);
  const readsBefore = w.reads.getIssue, syncBefore = w.repo.calls.sync;
  for (let pass = 0; pass < 3; pass++) assert.equal(w.decide([actor]), "wait");
  assert.equal(w.reads.getIssue, readsBefore, "no hull is read or issued on non-durable custody");
  assert.equal(w.repo.calls.sync, syncBefore + 1, "ONE bounded settle, not one per pass");
  assert.equal(w.warns.filter(l => /departure readers waiting/.test(l)).length, 1, "rate-limited WARN (once per minute)");
  w.repo.release(); // the ack
  assert.equal(w.decide([actor]), "yes", "liveness: decides again once the write is acknowledged");
});

test("H1-g: Monitor / census reader chain makes 0 flushTableSync calls with a mark owed", () => {
  const w = world(); w.owe();
  const syncBefore = w.repo.calls.sync;
  const read = w.supply.departureCached;
  assert.equal(typeof read, "function", "departureCached exists");
  for (let i = 0; i < 5; i++) read([actor]);
  assert.equal(w.repo.calls.sync, syncBefore);
  const src = fs.readFileSync(path.join(AT, "livingUniverseRuntime.js"), "utf8");
  const body = src.slice(src.indexOf("function roleWorkOperatingBlocker"), src.indexOf("function createSnapshotOperatingBlocker"));
  assert.match(body, /if \(!decider\) return deploymentSupply\.departureCached\(actors\)/, "readers are cache-only");
  assert.match(src, /roleWorkOperatingBlocker\(flight, true\)/, "the one decider (solo split) uses the tri-state");
  assert.match(body, /STOCK_FENCE_PENDING/);
});

test("H1 source pin: no canDepart caller remains in the runtime; the sites use the tri-state or the cache", () => {
  for (const file of fs.readdirSync(AT).filter(f => f.endsWith(".js") && f !== "livingDeploymentSupply.js")) {
    const text = fs.readFileSync(path.join(AT, file), "utf8");
    assert.ok(!/deploymentSupply\.canDepart\(/.test(text), `${file} still calls canDepart`);
  }
  const src = fs.readFileSync(path.join(AT, "livingUniverseRuntime.js"), "utf8");
  assert.match(src, /deploymentSupply\.departureNow\(\[pilot\]\) !== "yes"/);
  assert.match(src, /deploymentSupply\.departureNow\(sortie\) !== "yes"/);
  assert.match(src, /hasIssuedFlightFits: flight => deploymentSupply\.departureCached\(/);
  assert.match(src, /wingSupplyState: flightAssignmentSupplyState/);
});

// ---- conflict: a running fight's attacker wing with a stock mark owed ----
function conflictFixtureFiles() { return fs.readFileSync(path.join(__dirname, "livingConflictRuntime.test.js"), "utf8"); }

test("H1 conflict: a 'wait' wing never ends the fight ('attacker-lost'), 3 passes; a definite loss still does", () => {
  const src = fs.readFileSync(path.join(AT, "livingConflictRuntime.js"), "utf8");
  assert.match(src, /adapters\.wingSupplyState/);
  const encounter = { encounterID: "E1", defenderFlightID: "d", targetSystemID: 5, attackerFlightID: "a1", attackerFlightIDs: ["a1", "a2"] };
  const state = { flights: {
    d: { flightID: "d", encounterID: "E1", currentSystemID: 5 },
    a1: { flightID: "a1", encounterID: "E1" }, a2: { flightID: "a2", encounterID: "E1" } } };
  const findStartBlocker = conflict._testing.findStartBlocker;
  assert.equal(typeof findStartBlocker, "function", "findStartBlocker is exported for the row");
  let answer = "wait";
  const adapters = { isWingSupplied: () => answer === true, wingSupplyState: () => answer };
  for (let pass = 0; pass < 3; pass++) assert.equal(findStartBlocker(state, encounter, adapters), null, "unchanged while waiting");
  answer = false;
  assert.equal(findStartBlocker(state, encounter, adapters), "attacker-lost");
  answer = true;
  assert.equal(findStartBlocker(state, encounter, adapters), null);
  // the boolean-only adapter (what 3034493c8 had) maps wait -> false = 'attacker-lost': the bite
  assert.equal(findStartBlocker(state, encounter, { isWingSupplied: () => false }), "attacker-lost");
  void conflictFixtureFiles;
});

// ---- protection ----
function protectionFixture() {
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const returns = [];
  const journeys = {
    pathTo: (a, b) => (a === b ? [a] : [a, b]),
    assign(id, spec) { const f = state.flights[id]; if (f.missionJourney) return { success: false }; f.missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
    divert(id, ownerID, destination) { const f = state.flights[id]; Object.assign(f.missionJourney, { destination, status: "outbound" }); return { success: true }; },
    returnHome(id) { state.flights[id].missionJourney.status = "returning"; returns.push(id); return { success: true }; },
  };
  const add = (id, role = "police", corp = 1) => {
    const f = { flightID: id, family: role === "police" ? "police" : role, routeID: "trade", currentSystemID: 1, homeCorporationID: corp,
      operationalBaseStationID: corp * 100, actorIDs: [id], actors: [{ role, corporationID: corp, factionID: 10, homeStationID: corp * 100 }],
      force: 4, phase: "docked", nextTransitionAtMs: 0 };
    state.flights[id] = f;
    if (!state.corporateTerritories.corporations.some(c => c.corporationID === corp)) {
      state.corporateTerritories.corporations.push({ corporationID: corp, bases: [{ stationID: corp * 100, systemID: 1, operatingSystemIDs: [1, 2, 3] }] });
    }
    return f;
  };
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force, getCorporationAffiliation: () => ({ factionID: 10 }),
    available: f => (f.stockWait ? "wait" : !f.grounded), system: () => ({ factionID: 10, security: 0.3 }), journeys,
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }) };
  const p = createProtection(d, { factionCorporations: [9] });
  const report = (f, now = 1000) => p.report(f, { id: `distress:${now}`, source: "distress", systemID: f.currentSystemID, strength: 3 }, now);
  return { p, state, add, report, returns };
}

test("H1 protection: an active escort whose guard answers 'wait' is kept (no release, no return home), 3 passes; false still withdraws", () => {
  const { p, add, report, returns } = protectionFixture();
  const f = add("freight", "hauler"), guard = add("guard"); report(f);
  p.tick(1001);
  guard.missionJourney.status = "arrived";
  const order = f.securityAssignment;
  assert.ok(order, "escort order active");
  guard.stockWait = true;
  for (let pass = 0; pass < 3; pass++) {
    p.hold(f, 1002 + pass);
    assert.equal(f.securityAssignment, order, `order kept on pass ${pass}`);
  }
  assert.deepEqual(returns, [], "no guard sent home ('protection-withdrawn' / 'guard-unavailable')");
  guard.stockWait = false; guard.grounded = true; // the mark cleared and the answer is a real 'no'
  p.hold(f, 1010);
  assert.equal(f.securityAssignment, null, "a definite 'unavailable' withdraws exactly as before");
  assert.deepEqual(returns, ["guard"]);
});

test("H1 protection: 'wait' is 'not available' for a NEW call (candidate filter)", () => {
  const { p, add, report, state } = protectionFixture();
  const f = add("freight", "hauler"), guard = add("guard"), home = add("home"); report(f);
  guard.stockWait = true; home.stockWait = true;
  p.tick(1001);
  assert.equal(f.securityAssignment ?? undefined, undefined, "no new call on waiting guards");
  assert.equal(state.flights.guard.missionJourney, undefined);
});
