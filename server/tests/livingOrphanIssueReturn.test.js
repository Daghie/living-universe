"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const { returnOrphanedIssues, findOrphanedIssues, OPERATION_PREFIX } =
  require("../src/space/npc/ambientTraffic/livingOrphanIssueReturn");
const T = 1_700_000_000_000;

function scene() {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
  });
  const state = runtime.plan.buildPopulationPlan(1000, T);
  runtime._testing.setRuntimeStateForTest(state, T);
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.clear();
  runtime.machines.ensureCorporationStockGenesis(state, T);
  return { runtime, state, ledger };
}
const balances = ledger => new Map(ledger.factionResources.listBalances().filter(row => row.available > 0)
  .map(row => [`${row.factionID}:${row.stationID}:${row.typeID}`, row.available]));
const issueOf = (ledger, actor, token = actor.stockReservationID) => ledger.deployments.getIssue(actor.corporationID, token);

test("both custody tokens of an unfinished hauler exchange are protected until replay finishes", () => {
  const state = { actors: { pilot: { actorID: "pilot", corporationID: 42, stockReservationID: "pilot:0:small",
    haulerMoveupIntent: { corporationID: 42, oldToken: "pilot:0:small", newToken: "pilot:1:large" } } } };
  const operations = ["pilot:0:small", "pilot:1:large", "pilot:2:older"].map(token => ({
    token, actorID: "pilot", corporationID: 42, shipTypeID: 10, stationID: 100,
    status: "issued", items: [{ typeID: 10, quantity: 1 }] }));
  assert.deepEqual(findOrphanedIssues(state, operations).map(row => row.token), ["pilot:2:older"]);
  state.actors.pilot.stockReservationID = "pilot:1:large";
  assert.deepEqual(findOrphanedIssues(state, operations).map(row => row.token), ["pilot:2:older"]);
  delete state.actors.pilot.haulerMoveupIntent;
  assert.deepEqual(findOrphanedIssues(state, operations).map(row => row.token), ["pilot:0:small", "pilot:2:older"]);
});

test("fits whose pilot no longer holds them go back at their own station, once each; living pilots are untouched", { skip, timeout: 170000 }, () => {
  const { state, ledger } = scene();
  const actors = Object.values(state.actors).filter(actor => actor.stockDrawn === true && actor.stockReservationID);
  const [reEmployed1, reEmployed2, reEmployed3, vanished, living, retiring] = actors.slice(0, 6);
  const tokens = Object.fromEntries(Object.entries({ reEmployed1, reEmployed2, reEmployed3, vanished, living, retiring })
    .map(([name, actor]) => [name, actor.stockReservationID]));
  const operations = Object.fromEntries(Object.entries({ reEmployed1, reEmployed2, reEmployed3, vanished, living, retiring })
    .map(([name, actor]) => [name, issueOf(ledger, actor)]));

  // A rebuilt world: three numbers now belong to other pilots, one is gone, one
  // pilot still holds its ship, and one ship is held by a retirement.
  for (const actor of [reEmployed1, reEmployed2, reEmployed3, retiring]) { actor.stockReservationID = null; actor.stockDrawn = false; }
  delete state.actors[vanished.actorID];
  state.retirements = { r1: { operationID: "r1", heldEquipment: [{ actorID: retiring.actorID, token: tokens.retiring }] } };

  const found = findOrphanedIssues(state, ledger.factionResources.listCustody()).map(op => op.token).sort();
  assert.deepEqual(found, [tokens.reEmployed1, tokens.reEmployed2, tokens.reEmployed3, tokens.vanished].sort());

  const before = balances(ledger);
  const outcome = returnOrphanedIssues({ ledger, state, nowMs: T + 1000 });
  assert.deepEqual(outcome, { found: 4, returned: 4, failed: 0 });

  // Exactly the four complete fits reappeared, each at the station it was issued from.
  const expected = new Map(before);
  for (const name of ["reEmployed1", "reEmployed2", "reEmployed3", "vanished"]) {
    const operation = operations[name];
    for (const item of operation.items) {
      const key = `${operation.factionID}:${operation.stationID}:${item.typeID}`;
      expected.set(key, (expected.get(key) || 0) + item.quantity);
    }
    const after = ledger.deployments.getIssue(operation.corporationID, operation.token);
    assert.equal(after.status, "returned");
    assert.equal(after.returnSettlement.stationID, operation.stationID);
    assert.equal(after.returnSettlement.operationID, `${OPERATION_PREFIX}${operation.token}`);
    assert.deepEqual(after.returnSettlement.missingItems, []);
  }
  assert.deepEqual([...balances(ledger)].sort(), [...expected].sort());
  assert.equal(issueOf(ledger, living).status, "issued", "a living pilot's ship is never touched");
  assert.equal(ledger.deployments.getIssue(retiring.corporationID, tokens.retiring).status, "issued", "a retirement's held ship is not orphaned");

  // One receipt each, and a replay changes nothing.
  const receipts = token => ledger.factionResources.listReceipts().filter(row => row.token === token && row.kind === "returned");
  for (const name of ["reEmployed1", "reEmployed2", "reEmployed3", "vanished"]) assert.equal(receipts(tokens[name]).length, 1);
  const settled = [...balances(ledger)];
  assert.deepEqual(returnOrphanedIssues({ ledger, state, nowMs: T + 2000 }), { found: 0, returned: 0, failed: 0 });
  assert.deepEqual([...balances(ledger)], settled);
  for (const name of ["reEmployed1", "vanished"]) assert.equal(receipts(tokens[name]).length, 1);
});

test("an interrupted return commits nothing, and a world with no pilots returns nothing", { skip, timeout: 170000 }, () => {
  const { state, ledger } = scene();
  const [first, second, third] = Object.values(state.actors).filter(actor => actor.stockReservationID);
  const tokens = [first, second, third].map(actor => actor.stockReservationID);
  for (const actor of [first, second, third]) { actor.stockReservationID = null; actor.stockDrawn = false; }
  const before = [...balances(ledger)];

  const real = ledger.deployments.returnFit;
  let calls = 0;
  ledger.deployments.returnFit = function returnFit(details) {
    calls += 1;
    if (calls === 3) throw new Error("RETURN_INTERRUPTED");
    return real.call(this, details);
  };
  try {
    assert.throws(() => returnOrphanedIssues({ ledger, state, nowMs: T + 1 }), /RETURN_INTERRUPTED/);
  } finally {
    ledger.deployments.returnFit = real;
  }
  assert.deepEqual([...balances(ledger)], before, "nothing half-returned");
  for (const [index, actor] of [first, second, third].entries()) {
    assert.equal(ledger.deployments.getIssue(actor.corporationID, tokens[index]).status, "issued");
  }
  assert.equal(returnOrphanedIssues({ ledger, state, nowMs: T + 2 }).returned, 3);

  // With no pilots at all every token would look orphaned: nothing is returned.
  assert.deepEqual(returnOrphanedIssues({ ledger, state: { actors: {}, flights: {} }, nowMs: T + 3 }),
    { found: 0, returned: 0, failed: 0 });
});

test("a pilot that inherited an old pilot's number in another corporation does not hide the old pilot's issued fit", () => {
  const issued = { status: "issued", shipTypeID: 5, items: [{ typeID: 5, quantity: 1 }], stationID: 10,
    actorID: "living_actor_0007", token: "living_actor_0007:0:doctrine", corporationID: 100 };
  const newPilot = { actorID: "living_actor_0007", corporationID: 200, stockReservationID: "living_actor_0007:0:doctrine" };
  const state = { actors: { living_actor_0007: newPilot } };
  assert.deepEqual(findOrphanedIssues(state, [issued]).map(op => op.token), [issued.token],
    "the same token held by another corporation's pilot is not this fit's holder");
  newPilot.corporationID = 100;
  assert.deepEqual(findOrphanedIssues(state, [issued]), [], "its own pilot still holds it");
  // A holder that does not record its corporation protects the token for all of them.
  newPilot.corporationID = 200;
  state.retirements = { r: { heldEquipment: [{ actorID: "living_actor_0007", token: issued.token }] } };
  assert.deepEqual(findOrphanedIssues(state, [issued]), []);
});
