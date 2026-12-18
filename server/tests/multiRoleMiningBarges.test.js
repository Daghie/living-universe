"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createMiningRefits } = require("../src/_secondary/multiRoleMiningRefits");
const { grantMiningBarges, AUTHORITY, tokenFor } = require("../src/_secondary/multiRoleMiningBarges");
const { reserveItems } = require("../src/_secondary/multiRoleMiningFits");

const ENTRY = 9, BARGE = 10, WRONG = 11, CORP = 42, HOME = 100;
const ENTRY_FIT = [{ typeID: ENTRY, quantity: 1 }, { typeID: 31, quantity: 2 }];
const BARGE_FIT = [{ typeID: BARGE, quantity: 1 }, { typeID: 30, quantity: 1 }, { typeID: 101, quantity: 2 }];
const resolveFit = actor => ({ shipTypeID: actor.shipTypeID, items: actor.shipTypeID === BARGE ? BARGE_FIT
  : [{ typeID: actor.shipTypeID, quantity: 1 }, ...ENTRY_FIT.slice(1)] });

// Existing-world pilots: `old` and `old2` fly Ventures above entry tier; `entry`
// is entry tier; `barge` already flies its barge; `support` is not a miner.
function fixture({ wrongHull = false } = {}) {
  const stored = new Map();
  let failWrites = 0;
  const pointers = shipTypeID => ({ ore: { doctrineID: shipTypeID === BARGE ? "barge:ore" : "entry:ore", shipTypeID } });
  const pilot = (actorID, shipTypeID, tier, extra = {}) => ({ actorID, role: "miner", corporationID: CORP,
    factionID: 500001, homeStationID: HOME, stockLocationStationID: HOME, flightID: "wing", skillTier: tier,
    shipTypeID, doctrineID: shipTypeID === BARGE ? "barge:ore" : "entry:ore", stockGeneration: 0,
    stockReservationID: `${actorID}:0`, stockDrawn: true, miningFits: pointers(tier === "entry" ? ENTRY : BARGE), ...extra });
  const state = { actors: {}, flights: {}, miningKitMigration: { revision: 1,
    actorIDs: ["old", "old2", "entry", "barge", "support"] } };
  for (const actor of [pilot("old", ENTRY, "competent"), pilot("old2", wrongHull ? WRONG : ENTRY, "specialist"), pilot("entry", ENTRY, "entry"),
    pilot("barge", BARGE, "competent")]) state.actors[actor.actorID] = actor;
  state.actors.support = { actorID: "support", role: "mining_support", corporationID: CORP, homeStationID: HOME,
    shipTypeID: ENTRY, skillTier: "competent", miningFits: pointers(BARGE) };
  state.flights.wing = { flightID: "wing", family: "miner", phase: "docked", actorIDs: ["old", "old2", "entry", "barge"] };
  const ledger = { deployments: null };
  const create = () => {
    ledger.deployments = createDeploymentStock({
      read: (key, fallback) => stored.get(key) || fallback,
      write: (key, row) => {
        if (failWrites > 0) { failWrites--; return false; }
        stored.set(key, structuredClone(row)); return true;
      },
    });
  };
  create();
  // Issue each pilot's current fit so a refit has a hull to return.
  for (const actor of Object.values(state.actors)) {
    const items = resolveFit(actor).items, details = { corporationID: CORP, stationID: HOME,
      actorID: actor.actorID, shipTypeID: actor.shipTypeID, token: actor.stockReservationID || `s:${actor.actorID}`, items };
    ledger.deployments.credit({ corporationID: CORP, stationID: HOME, token: `initial:${actor.actorID}`, items });
    if (actor.role === "miner") {
      assert.equal(ledger.deployments.reserve(details).success, true);
      assert.equal(ledger.deployments.issue(details).success, true);
    }
  }
  const grant = (over = {}) => grantMiningBarges({ state, actors: Object.values(state.actors), ledger, resolveFit,
    nowMs: 100, entryShipTypeID: ENTRY, ...over });
  const refits = () => createMiningRefits({ ledger: () => ledger, resolveFit, actor: id => state.actors[id],
    flight: id => state.flights[id], actors: f => f.actorIDs.map(id => state.actors[id]), berth: () => HOME,
    markActor() {}, markFlight() {}, checkpoint: () => true, healthy: () => true, holdUnits: () => 0,
    isBoarding: () => false });
  const shelf = () => ({ ...ledger.deployments.get(CORP).bases[HOME] });
  const receipts = () => Object.entries(ledger.deployments.get(CORP).operations)
    .filter(([, op]) => op.authority === AUTHORITY);
  return { state, ledger, grant, refits, shelf, receipts, stored,
    restart: create, failNextWrites: n => { failWrites = n; } };
}

test("each existing above-entry pilot still in an entry hull gets exactly one complete tier ore fit at home", () => {
  const f = fixture(), before = f.shelf();
  const result = f.grant();
  assert.equal(result.bargesGranted, 2);
  assert.equal(result.bargeUnitsGranted, 2 * BARGE_FIT.reduce((sum, row) => sum + row.quantity, 0));
  const after = f.shelf();
  assert.equal(after[BARGE] - (before[BARGE] || 0), 2, "one barge hull per eligible pilot");
  assert.equal(after[101] - (before[101] || 0), 4); assert.equal(after[30] - (before[30] || 0), 2);
  assert.equal(after[ENTRY], before[ENTRY], "no entry hull is granted");
  assert.deepEqual(f.receipts().map(([token]) => token).sort(), [tokenFor("old"), tokenFor("old2")].sort());
  for (const [, op] of f.receipts()) {
    assert.equal(op.status, "credited"); assert.equal(op.stationID, HOME); assert.deepEqual(op.items,
      [...BARGE_FIT].sort((a, b) => a.typeID - b.typeID));
  }
});

test("a specialist in another barge gets its tier fit once and returns that old hull as a home spare", () => {
  const f = fixture({ wrongHull: true }), before = f.shelf();
  assert.equal(f.grant().bargesGranted, 2);
  const once = f.shelf();
  f.restart();
  assert.equal(f.grant().bargesGranted, 0);
  assert.deepEqual(f.shelf(), once);
  assert.equal(f.refits().refitWing(f.state.flights.wing, "ore", 300).success, true);
  assert.equal(f.state.actors.old2.shipTypeID, BARGE);
  assert.equal(f.shelf()[WRONG] - (before[WRONG] || 0), 1, "old barge returned to home stock");
  assert.equal(f.shelf()[ENTRY] - (before[ENTRY] || 0), 1);
  f.restart();
  assert.equal(f.grant().bargesGranted, 0);
  assert.equal(f.shelf()[WRONG], 1);
});

test("retained specialist Hulks are excluded even if a saved pointer already names the new tier hull", () => {
  const f = fixture({ wrongHull: true });
  assert.equal(f.grant({ retainedShipTypeIDs: [WRONG] }).bargesGranted, 1);
  assert.equal(f.ledger.deployments.getIssue(CORP, tokenFor("old2")), null);
  assert.equal(f.state.actors.old2.shipTypeID, WRONG);
});

test("entry-tier pilots, pilots already in a barge, support pilots and non-cohort pilots get nothing", () => {
  const f = fixture(), before = f.shelf();
  f.state.actors.outsider = { ...f.state.actors.old, actorID: "outsider", stockReservationID: "outsider:0" };
  f.grant();
  for (const id of ["entry", "barge", "support", "outsider"]) {
    assert.ok(!f.ledger.deployments.getIssue(CORP, tokenFor(id)), id);
  }
  assert.equal(f.receipts().length, 2);
  // An already-in-barge world has nothing to grant at all.
  const g = fixture(); delete g.state.actors.old; delete g.state.actors.old2;
  assert.deepEqual(g.grant(), { bargesGranted: 0, bargeUnitsGranted: 0, bargesDeferred: 0 });
  assert.equal(before[BARGE], f.shelf()[BARGE] - 2);
});

test("a new world is a no-op: pilots start in their tier barge, even as this boot's genesis pilots", () => {
  const f = fixture();
  f.state.miningKitMigration.actorIDs = [];
  for (const actor of Object.values(f.state.actors)) if (actor.role === "miner") {
    Object.assign(actor, { shipTypeID: actor.skillTier === "entry" ? ENTRY : BARGE });
  }
  const before = f.shelf();
  assert.equal(f.grant({ genesisActors: new Set(Object.keys(f.state.actors)) }).bargesGranted, 0);
  assert.deepEqual(f.shelf(), before); assert.equal(f.receipts().length, 0);
  // A migrated pilot outside the frozen cohort is also left alone.
  assert.equal(f.grant().bargesGranted, 0);
});

test("exactly once across restart and replay; spending the barge or losing its hull never refills it", () => {
  const f = fixture();
  assert.equal(f.grant().bargesGranted, 2);
  const once = f.shelf();
  for (let boot = 0; boot < 3; boot++) {
    assert.equal(f.grant().bargesGranted, 0, "same-process replay");
    f.restart();
    assert.equal(f.grant().bargesGranted, 0, "restart replay");
  }
  assert.deepEqual(f.shelf(), once);
  // The pilot's barge is moved away and consumed; the receipt still stands.
  assert.equal(f.ledger.deployments.transfer({ corporationID: CORP, stationID: HOME, destinationStationID: 200,
    token: "factory-took-barges", items: [{ typeID: BARGE, quantity: 2 }] }).success, true);
  f.restart();
  assert.equal(f.grant().bargesGranted, 0);
  assert.equal(f.shelf()[BARGE] || 0, 0);
  // A changed future fit cannot collide with or re-credit a spent token.
  assert.equal(f.grant({ resolveFit: () => ({ items: [{ typeID: BARGE, quantity: 1 }, { typeID: 7, quantity: 1 }] }) })
    .bargesGranted, 0);
});

test("a crash between the grant and its receipt grants nothing or exactly one, never zero or two", () => {
  // The credit and its permanent token are one ledger write. A failed write
  // leaves neither; the next boot grants once; later boots grant nothing.
  const f = fixture(), before = f.shelf();
  f.failNextWrites(1);
  assert.throws(() => f.grant(), /DEPLOYMENT_STOCK_WRITE_FAILED/);
  f.restart();
  assert.deepEqual(f.shelf(), before, "nothing durable after the failed write");
  assert.equal(f.receipts().length, 0);
  assert.equal(f.grant().bargesGranted, 2, "the grant is not lost");
  f.restart();
  assert.equal(f.grant().bargesGranted, 0, "and not repeated");
  // Crash after the first pilot's credit became durable but before the second's:
  const g = fixture(), start = g.shelf();
  g.failNextWrites(0);
  const original = g.ledger.deployments.credit; let calls = 0;
  g.ledger.deployments.credit = details => {
    if (++calls === 2) throw Error("simulated process death");
    return original(details);
  };
  assert.throws(() => g.grant(), /simulated process death/);
  g.restart();
  assert.equal(g.receipts().length, 1, "only the durable receipt survived");
  assert.equal(g.grant().bargesGranted, 1, "the lost grant is made, the receipted one is not repeated");
  assert.equal(g.shelf()[BARGE] - (start[BARGE] || 0), 2);
  g.restart();
  assert.equal(g.grant().bargesGranted, 0);
});

test("an unresolved fit or home defers without a receipt and is granted on a later boot", () => {
  const f = fixture();
  assert.equal(f.grant({ resolveFit: () => null }).bargesDeferred, 2);
  assert.equal(f.receipts().length, 0);
  assert.equal(f.grant({ entryShipTypeID: 0 }).bargesGranted, 0);
  f.state.actors.old.homeStationID = 0;
  assert.deepEqual([f.grant().bargesGranted, f.grant().bargesDeferred], [1, 1]);
  f.state.actors.old.homeStationID = HOME;
  assert.equal(f.grant().bargesGranted, 1);
  assert.equal(f.grant().bargesGranted, 0);
});

test("retiring pilots wait; a retirement's replacement identity is never in the cohort and gets nothing", () => {
  const f = fixture();
  f.state.actors.old.retirementOperationID = "retire-1";
  f.state.actors.old2.pendingIceDestruction = { id: "ice" };
  assert.equal(f.grant().bargesGranted, 0);
  // The replacement is a new identity created after the cohort froze.
  f.state.actors.replacement = { ...f.state.actors.old, actorID: "replacement", retirementOperationID: null,
    stockReservationID: "replacement:0", replacementCount: 1 };
  assert.equal(f.grant().bargesGranted, 0);
  assert.ok(!f.ledger.deployments.getIssue(CORP, tokenFor("replacement")));
  // Once the original's custody is released it keeps its single entitlement,
  // and the identity (not the ship) owns the receipt.
  f.state.actors.old2.pendingIceDestruction = null;
  assert.equal(f.grant().bargesGranted, 1);
  f.state.actors.old.retirementOperationID = null;
  assert.equal(f.grant().bargesGranted, 1);
  assert.equal(f.grant().bargesGranted, 0);
});

test("the grant ledger is conserved: stock rises by exactly the receipted fits; the swap moves hulls, creates nothing", () => {
  const f = fixture();
  const total = () => {
    const sum = new Map(), add = (id, n) => sum.set(Number(id), (sum.get(Number(id)) || 0) + n);
    for (const [id, n] of Object.entries(f.shelf())) add(id, n);
    for (const op of Object.values(f.ledger.deployments.get(CORP).operations)) {
      if (op.status === "issued" || op.status === "reserved") for (const item of op.items) add(item.typeID, item.quantity);
    }
    return sum;
  };
  const before = total(), shelfEntry = f.shelf()[ENTRY];
  f.grant();
  const granted = new Map();
  for (const [, op] of f.receipts()) for (const item of op.items) granted.set(item.typeID, (granted.get(item.typeID) || 0) + item.quantity);
  const afterGrant = total();
  for (const id of new Set([...before.keys(), ...afterGrant.keys()])) {
    assert.equal((afterGrant.get(id) || 0) - (before.get(id) || 0), granted.get(id) || 0, `type ${id}`);
  }
  // The wing departs for ore: the existing ore refit swaps each Venture for the
  // granted barge at home. Nothing is created or destroyed by the swap.
  assert.equal(f.refits().refitWing(f.state.flights.wing, "ore", 300).success, true);
  assert.deepEqual([...total()].sort(), [...afterGrant].sort());
  for (const id of ["old", "old2"]) {
    assert.equal(f.state.actors[id].shipTypeID, BARGE); assert.equal(f.state.actors[id].actorID, id);
    assert.equal(f.state.actors[id].corporationID, CORP);
  }
  assert.equal(f.state.actors.entry.shipTypeID, ENTRY); assert.equal(f.state.actors.barge.shipTypeID, BARGE);
  // Both entry hulls came back to stock; no further grant is ever made.
  assert.equal(f.shelf()[ENTRY], shelfEntry + 2);
  f.restart();
  assert.equal(f.grant().bargesGranted, 0);
  assert.deepEqual([...total()].sort(), [...afterGrant].sort());
});

test("the protected tier-upgrade package matches the granted barge fit", () => {
  const actor = { ...fixture().state.actors.old, shipTypeID: ENTRY, stockDrawn: true };
  const reserved = reserveItems(actor, resolveFit, 2, false);
  // `tier-upgrade` holds one complete ore fit; the grant is that same fit.
  const oreFit = new Map(BARGE_FIT.map(item => [item.typeID, item.quantity]));
  for (const [typeID, quantity] of oreFit) {
    assert.ok((reserved.find(row => row.typeID === typeID)?.quantity || 0) >= quantity, `type ${typeID}`);
  }
});

test("separate processes and a world epoch change cannot grant a second barge", () => {
  const root = path.resolve(__dirname, "../src");
  const run = body => {
    const result = spawnSync(process.execPath, ["--max-old-space-size=768", "-e", `
      const ledger = require(${JSON.stringify(path.join(root, "space/npc/ambientTraffic/livingCorporationStock"))}).createCorporationStockLedger();
      const universe = require(${JSON.stringify(path.join(root, "space/npc/ambientTraffic/livingUniverseState"))});
      const { grantMiningBarges } = require(${JSON.stringify(path.join(root, "_secondary/multiRoleMiningBarges"))});
      const resolveFit = actor => ({ items: [{ typeID: actor.shipTypeID, quantity: 1 }, { typeID: 5, quantity: 2 }] });
      const grant = state => grantMiningBarges({ state, actors: Object.values(state.actors), ledger, resolveFit,
        nowMs: 100, entryShipTypeID: 1 });
      ${body}
      process.exit(0);
    `], { env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  run(`const state = universe.buildDefaultState(); state.createdAtMs = 1;
    // The pilot's ore fit is a Retriever (2); it still flies the entry hull (1).
    state.actors.pilot = { actorID: "pilot", role: "miner", corporationID: 42, homeStationID: 10, shipTypeID: 1,
      doctrineID: "entry", miningFits: { ore: { doctrineID: "ore", shipTypeID: 2 } } };
    state.miningKitMigration = { revision: 1, actorIDs: ["pilot"] };
    universe.writeState(state, { force: true, fullRewrite: true });
    if (!universe.flushDurably().success) throw Error("population not durable");
    const first = grant(state); if (first.bargesGranted !== 1) throw Error("initial barge grant missing");
    ledger.deployments.transfer({ corporationID: 42, stationID: 10, destinationStationID: 11,
      token: "spent-barge", items: [{ typeID: 2, quantity: 1 }] });`);
  run(`const state = universe.readState();
    if (grant(state).bargesGranted !== 0) throw Error("restart granted a barge twice");
    state.createdAtMs = 999; if (grant(state).bargesGranted !== 0) throw Error("world epoch refilled a barge");`);
  const output = run(`console.log("RESULT=" + JSON.stringify(ledger.deployments.get(42).bases));`);
  const bases = JSON.parse(output.match(/RESULT=(.+)/)[1]);
  assert.equal(bases[10][2], 0, "the single granted hull left with its transfer and was not refilled");
  assert.equal(bases[10][5], 2, "the fit's modules were granted once");
  assert.equal(bases[10][1], undefined, "no entry hull is granted");
});
