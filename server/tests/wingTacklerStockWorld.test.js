"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// Coordinator, 28 Oct 2026 (played-world review): a played world's corporations
// hold no Warp Scrambler I stock. A pilot pointed at its rung's `_tackler`
// variant must not hold its wing at home for want of one: it flies the rung's
// own fit (disruptor tackle, as before) and the wing departs.

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));
const { emptyShelf } = require("./helpers/deploymentStock");
const T1 = 1_700_000_000_000;
const GATE = "livingUniverseCorporationStockGroundUnsuppliedPilots";

function withGroundingOn(body) {
  const had = Object.prototype.hasOwnProperty.call(config, GATE);
  const previous = config[GATE];
  config[GATE] = true;
  try { return body(); } finally { if (had) config[GATE] = previous; else delete config[GATE]; }
}

test("a tackler with no scram in its corporation's stock flies its rung's fit and the wing departs", { skip }, () => {
  withGroundingOn(() => {
    const api = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseRuntime"))
      .createLivingUniverseRuntime();
    const state = api.plan.buildPopulationPlan(400, T1);
    api._testing.setRuntimeStateForTest(state, T1);
    const ledger = api.machines.getCorporationStockLedger();
    ledger.clear();
    api.machines.ensureCorporationStockGenesis(state, T1);
    const actor = Object.values(state.actors).find(a => String(a.doctrineID).endsWith("_tackler") &&
      Number(a.corporationID) > 0);
    assert.ok(actor, `a tackler pilot in the plan (${Object.values(state.actors).filter(a => /_tackler$/.test(a.doctrineID)).length})`);
    const variantID = actor.doctrineID;
    const rungID = variantID.replace(/_tackler$/, "");
    const shipTypeID = Number(actor.shipTypeID);

    // An existing-world corporation: an empty shelf, then exactly the rung's own
    // fit delivered -- hull, guns, disruptor, tank -- and no Warp Scrambler I.
    emptyShelf(ledger, actor);
    const npcData = require(path.join(repoRoot, "server/src/space/npc/npcData"));
    const resolveFit = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingDeploymentFits"))
      .createDeploymentFitResolver(npcData, null, { readRevision: null });
    const rungFit = resolveFit({ ...actor, doctrineID: rungID, profileID: rungID });
    assert.ok(rungFit, "the rung's fit resolves");
    const scram = require(path.join(repoRoot, "server/src/space/npc/governance/doctrineAuthoring"))
      .itemTypeIDByName("Warp Scrambler I", "test");
    assert.equal(rungFit.items.some(item => item.typeID === scram), false, "the rung carries no scram");
    ledger.deployments.credit({ corporationID: Number(actor.corporationID), stationID: Number(actor.homeStationID),
      token: `test-rung:${actor.actorID}`, items: rungFit.items });

    const outcome = api.machines.issueReplacementHull(actor, shipTypeID, T1);
    assert.notEqual(outcome, "grounded", "the tackler is not grounded for want of a scram");
    assert.equal(actor.stockDrawn, true);
    assert.equal(actor.doctrineID, rungID, "it flies the rung's own fit");
    assert.equal(Number(actor.awaitingStockShipTypeID || 0), 0);
    const flight = Object.values(state.flights).find(f => (f.actorIDs || []).includes(actor.actorID));
    assert.equal(api.machines.shouldHoldFlightAwaitingStock(flight, T1), false, "the wing departs");
  });
});

test("with the scram in stock the tackler keeps its tackler fit", { skip }, () => {
  withGroundingOn(() => {
    const api = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseRuntime"))
      .createLivingUniverseRuntime();
    const state = api.plan.buildPopulationPlan(400, T1);
    api._testing.setRuntimeStateForTest(state, T1);
    const ledger = api.machines.getCorporationStockLedger();
    ledger.clear();
    api.machines.ensureCorporationStockGenesis(state, T1);
    const actor = Object.values(state.actors).find(a => String(a.doctrineID).endsWith("_tackler") &&
      Number(a.corporationID) > 0);
    const variantID = actor.doctrineID;
    emptyShelf(ledger, actor);
    const npcData = require(path.join(repoRoot, "server/src/space/npc/npcData"));
    const fit = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingDeploymentFits"))
      .createDeploymentFitResolver(npcData, null, { readRevision: null })(actor);
    ledger.deployments.credit({ corporationID: Number(actor.corporationID), stationID: Number(actor.homeStationID),
      token: `test-variant:${actor.actorID}`, items: fit.items });
    assert.notEqual(api.machines.issueReplacementHull(actor, Number(actor.shipTypeID), T1), "grounded");
    assert.equal(actor.doctrineID, variantID);
  });
});
