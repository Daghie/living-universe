"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createLivingSafeReturns } = require("../src/space/npc/ambientTraffic/livingSafeReturns");
const { outcomeKey } = require("../src/_secondary/capsuleerRecovery/outcomes");
const employer = require("../src/services/corporation/empireEmployers").EMPLOYERS[0];

for (const backend of ["faction", "legacy"]) {
  for (const scenario of ["uncredited before intake", "uncredited before settlement", "credited before settlement", "credited with stale lost-fit population"]) {
    test(`${backend} reconciles ${scenario} without wreck credit or hull resurrection`, () => {
      const rows = new Map();
      const ports = { read: (key, fallback) => rows.get(key) || fallback,
        write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
        flush() {}, authorize: () => true };
      const stock = backend === "faction" ? createFactionResources(ports) : createDeploymentStock(ports);
      const corporationID = backend === "faction" ? employer.corporationID : 42;
      const fit = { corporationID, token: "fit-a", actorID: "pilot-a", shipTypeID: 50,
        stationID: 10, items: [{ typeID: 50, quantity: 1 }, { typeID: 51, quantity: 1 }] };
      assert.equal(stock.credit({ ...fit, token: "seed" }).success, true);
      assert.equal(stock.reserve(fit).success, true); assert.equal(stock.issue(fit).success, true);
      const row = { id: "obsolete-return", phase: "prepared", worldCreatedAtMs: 9100,
        actorID: fit.actorID, corporationID, issueToken: fit.token, shipTypeID: 50,
        entityID: 980090000001, projectionID: "projection-a", generation: 2, flightID: "f",
        stationID: 20, systemID: 30000140, atMs: 100,
        cargo: [{ typeID: 1230, quantity: 125 }], otherCargo: [{ typeID: 1230, quantity: 125 }] };
      const pilot = { ownerKind: "livingUniverse", worldCreatedAtMs: 9100, pilotID: fit.actorID,
        issueToken: fit.token, generation: 2, corporationID };
      const loss = { id: outcomeKey(row.entityID, pilot), phase: "complete", removalConfirmed: true,
        sourceEntityID: row.entityID, pilot };
      const credited = !scenario.startsWith("uncredited"), settled = scenario.includes("stale");
      const beforeIntake = scenario.includes("intake");
      if (beforeIntake) loss.phase = "confirmed";
      if (credited) assert.equal(stock.safeReturnIssuedFit({ ...row, operationID: row.id }).success, true);
      if (settled) assert.equal(stock.lose({ ...fit, operationID: loss.id }).success, true);
      const getIssue = (corp, token, options) => backend === "faction"
        ? stock.getOperation(corp, token, options) : stock.getIssue(corp, token, options);
      const originalIssue = structuredClone(getIssue(corporationID, fit.token));
      const cargo = () => backend === "faction" ? stock.available(employer.factionID, 1230, 20)
        : Number(stock.get(corporationID).bases[20]?.[1230] || 0);
      // Preserve a stale population naming the original generation and token.
      // A proof may acknowledge replay; that never grants projection authority.
      const actor = { actorID: fit.actorID, corporationID, stockReservationID: fit.token,
        stockGeneration: 2, capsuleerProjectionID: row.projectionID, liveEntityID: row.entityID,
        state: "virtual", losses: settled ? 1 : 0, pilot: { characterID: 444 } };
      const originalPilot = structuredClone(actor);
      const state = { createdAtMs: 9100, actors: { [actor.actorID]: actor }, flights: {} };
      const intents = new Map([[row.id, structuredClone(row)]]);
      const storage = { get: (group, id) => structuredClone(group === "returns" ? intents.get(id)
        : !settled && id === loss.id ? loss : null),
        put: (_group, id, saved) => intents.set(id, structuredClone(saved)), *entries() { yield* intents; } };
      let acknowledgments = 0;
      const ledger = { deployments: { getIssue, safeReturnIssuedFit(details) {
        acknowledgments++; return stock.safeReturnIssuedFit(details);
      } } };
      const returns = createLivingSafeReturns({ storage, state: () => state, ledger: () => ledger,
        native: { getNativeEntity: () => null, flushNativeRemoval: () => ({ success: true }) },
        pending: () => beforeIntake, economy: () => ({}), entity: () => null,
        markActor() { assert.fail("obsolete intent projected the old hull"); }, markFlight() {}, releaseBudget() {},
        checkpoint: () => true, removeProjection: () => true });
      if (beforeIntake) {
        // Startup calls resume before the ordinary outcome/recovery owners.
        // Confirmed wreck custody must break this dependency without any credit.
        returns.resume();
        assert.deepEqual(returns.tick(1000), { visited: 0, completed: 0, pending: 0 });
      } else assert.deepEqual(returns.tick(1000, { limit: 1, budgetMs: 100 }), { visited: 1, completed: 1, pending: 0 });
      assert.equal(returns.blocked(actor), false);
      assert.equal(intents.get(row.id).phase, "complete");
      if (!settled) {
        assert.equal(intents.get(row.id).resolution, "combat-loss");
        assert.equal(intents.get(row.id).lossID, loss.id);
      }
      assert.equal(acknowledgments, credited ? 1 : 0, "only a committed proof invokes stock replay");
      assert.deepEqual(getIssue(corporationID, fit.token), originalIssue);
      assert.deepEqual(actor, originalPilot);
      assert.equal(cargo(), credited ? 125 : 0, "no cargo newly credited against confirmed destruction");
      if (!settled) assert.equal(stock.lose({ ...fit, operationID: loss.id }).success, true);
      const lost = structuredClone(getIssue(corporationID, fit.token));
      assert.equal(lost.status, "lost"); assert.equal(lost.lossSettlement.operationID, loss.id);
      assert.equal(cargo(), credited ? 125 : 0);
      assert.deepEqual(returns.tick(2000), { visited: 0, completed: 0, pending: 0 });
      assert.deepEqual(getIssue(corporationID, fit.token), lost);
      console.log("RETURN_LOSS_SETTLEMENT=" + JSON.stringify({ backend, scenario, cargo: cargo(), acknowledgments }));
    });
  }
}
