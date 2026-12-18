"use strict";

// b31 save-fence P3b F6 (R18 audit): returnHeldFit caught the ledger's error and returned only errorMsg, erasing the
// pending flag; the retirement callers then rebuilt a plain Error = a counted failure + WARN for what is only a pending
// fence. The flag now travels in the result (pending:true) and a real failure stays pending:false.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
const { pendingError } = require("../src/_secondary/persistencePending");

function supplyWith(returnFit) {
  const issue = { status: "issued", actorID: "A1", shipTypeID: 587, stationID: 60001, items: [{ typeID: 587, quantity: 1 }] };
  const ledger = { deployments: { getIssue: () => issue, returnFit } };
  return createDeploymentSupply({ getLedger: () => ledger, npcData: {}, getReserveDepth: () => 0,
    markActorDirty() {}, getSkillTier: () => 1, requestSupply() {}, resolveFit: () => null, trace: { event() {}, note() {}, line() {} } });
}
const actor = { actorID: "A1", corporationID: 5, stockReservationID: "tok", shipTypeID: 587, flightID: "F1" };

test("F6: a pending fence in returnHeldFit is reported as pending, not as a plain failure", () => {
  const supply = supplyWith(() => { throw pendingError({ pending: true }, "DEPLOYMENT_STOCK_FENCE_PENDING"); });
  const result = supply.returnHeldFit(actor, { operationID: "op" }, 1000);
  assert.equal(result.success, false);
  assert.equal(result.pending, true, "the caller can tell pending from failed");
  assert.match(result.errorMsg, /DEPLOYMENT_STOCK_FENCE_PENDING/);
});

test("F6: a real ledger failure stays a failure (pending false)", () => {
  const supply = supplyWith(() => { throw new Error("DEPLOYMENT_RETURN_FAILED"); });
  const result = supply.returnHeldFit(actor, { operationID: "op" }, 1000);
  assert.equal(result.success, false);
  assert.equal(result.pending, false);
});
