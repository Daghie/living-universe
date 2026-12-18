"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const worker = path.join(__dirname, "fixtures", "retirementPersistenceWorker.js");
const preparationWorker = path.join(__dirname, "fixtures", "retirementPersistenceReference.js");
const T0 = 1_800_000_000_000;
let virtualNowMs = T0;
let deadline;

// spawnSync blocks the test process, so its timeout must enforce the remaining
// lane budget itself. Leave time to report a hang before the outer lane expires.
// Run alone (no --test-timeout flag) the budget is the world lane's own per-test timeout, read from the lane
// so the two cannot drift: a stale 170 s copy cut this ~155 s fixture to 165 s and it died with ETIMEDOUT
// under load while the lane itself allows 300 s (#343).
const { TEST_TIMEOUT_MS: WORLD_LANE_TEST_TIMEOUT_MS } = require("../../tools/world-lane");
const laneTimeout = Number(process.execArgv.find(arg => arg.startsWith("--test-timeout="))
  ?.split("=")[1]) || WORLD_LANE_TEST_TIMEOUT_MS;

function normalizeItems(items) {
  const totals = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const typeID = Number(item && item.typeID);
    const quantity = Number(item && item.quantity);
    if (!(typeID > 0) || !(quantity > 0)) continue;
    totals.set(typeID, (totals.get(typeID) || 0) + quantity);
  }
  return [...totals]
    .sort((left, right) => left[0] - right[0])
    .map(([typeID, quantity]) => ({ typeID, quantity }));
}

function addItems(...manifests) {
  return normalizeItems(manifests.flat());
}

function multiplyItems(items, multiple) {
  return normalizeItems(items).map(item => ({
    typeID: item.typeID,
    quantity: item.quantity * multiple,
  }));
}

function subtractItems(required, available) {
  const held = new Map(normalizeItems(available).map(item => [item.typeID, item.quantity]));
  return normalizeItems(required).map(item => ({
    typeID: item.typeID,
    quantity: Math.max(0, item.quantity - Number(held.get(item.typeID) || 0)),
  })).filter(item => item.quantity > 0);
}

function run(action, { crash = false } = {}) {
  if (action !== "prepare-reference") virtualNowMs += 10_000;
  const remaining = Math.floor(deadline - performance.now());
  assert.ok(remaining > 0, `${action}: retirement fixture exhausted its lane budget`);
  const script = action === "prepare-reference" ? preparationWorker : worker;
  const result = spawnSync(process.execPath, [script, action, String(virtualNowMs)], {
    env: {
      ...process.env,
      EVEJS_GAMESTORE_OWNER_ROLE: "standalone",
    },
    encoding: "utf8",
    timeout: remaining,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  if (crash) {
    const stdout = String(result.stdout || "");
    // POSIX reports SIGKILL. Windows reports a self-kill as a non-zero status
    // with no signal, so there the boundary marker stands in for the signal.
    const stoppedAtBoundary = result.signal === "SIGKILL" || (
      process.platform === "win32" && result.signal === null
      && result.status !== null && result.status !== 0
      && stdout.includes("CRASH_BOUNDARY") && !/^RESULT=/m.test(stdout)
    );
    assert.ok(stoppedAtBoundary,
      `${action} did not stop at its injected process boundary\n${stdout}\n${result.stderr}`);
    return null;
  }
  assert.equal(result.status, 0,
    `${action} failed: ${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  const matches = [...String(result.stdout || "").matchAll(/^RESULT=(.+)$/gm)];
  assert.ok(matches.length > 0, `${action} did not emit a result\n${result.stdout}\n${result.stderr}`);
  const summary = JSON.parse(matches.at(-1)[1]);
  virtualNowMs = Math.max(virtualNowMs, Number(summary.actionEvidence?.nextNowMs) || 0);
  return summary;
}

function inspect() {
  return run("inspect");
}

function retirement(summary, kind) {
  return summary.retirements[summary.meta[`${kind}OperationID`]];
}

function corporation(summary, corporationID) {
  return summary.corporations[String(corporationID)];
}

function operation(summary, corporationID, token) {
  return corporation(summary, corporationID).operations[token] || null;
}

function factionReceipts(summary, token, kind = null) {
  return summary.factionReceipts.filter(receipt =>
    receipt.token === token && (!kind || receipt.kind === kind));
}

function baseItems(summary, corporationID, stationID) {
  const base = corporation(summary, corporationID).bases[String(stationID)] || {};
  return normalizeItems(Object.entries(base).map(([typeID, quantity]) => ({
    typeID: Number(typeID), quantity: Number(quantity),
  })));
}

function allUniqueBaseItems(summary, corporationIDs) {
  const pools = new Map();
  for (const corporationID of corporationIDs) {
    const row = corporation(summary, corporationID);
    const poolID = row.shared === true
      ? `faction:${row.factionID}`
      : `corporation:${corporationID}`;
    if (pools.has(poolID)) continue;
    pools.set(poolID, Object.values(row.bases || {}).flatMap(base =>
      Object.entries(base).map(([typeID, quantity]) => ({
        typeID: Number(typeID), quantity: Number(quantity),
      }))));
  }
  return addItems(...pools.values());
}

function assertLedgerConservation(summary, message) {
  const corporationIDs = Object.keys(summary.corporations).map(Number);
  const operations = corporationIDs.flatMap(corporationID =>
    Object.values(corporation(summary, corporationID).operations || {}));
  const sources = addItems(...operations
    .filter(operationRow => operationRow.status === "credited")
    .map(operationRow => operationRow.items));
  const custody = addItems(...operations
    .filter(operationRow => ["reserved", "issued", "in-transit"].includes(
      operationRow.status,
    ))
    .map(operationRow => operationRow.items));
  const lossesAndConsumption = addItems(
    ...operations
      .filter(operationRow => ["lost", "consumed"].includes(operationRow.status))
      .map(operationRow => operationRow.items),
    ...operations
      .filter(operationRow => operationRow.status === "returned")
      .map(operationRow => operationRow.returnSettlement &&
        operationRow.returnSettlement.missingItems || []),
  );
  const balances = allUniqueBaseItems(summary, corporationIDs);
  const accounted = addItems(balances, custody, lossesAndConsumption);
  assert.deepEqual(normalizeItems(sources), normalizeItems(accounted),
    `${message}\n${JSON.stringify({
      sources,
      balances,
      custody,
      lossesAndConsumption,
      operations: operations.map(operationRow => ({
        token: operationRow.token,
        corporationID: operationRow.corporationID,
        status: operationRow.status,
        items: operationRow.items,
        returnSettlement: operationRow.returnSettlement || null,
      })),
    })}`);
  return { sources, balances, custody, lossesAndConsumption, accounted };
}

function relevantBaseItems(summary, corporationID, stationID, typeIDs) {
  const wanted = new Set(typeIDs.map(Number));
  return baseItems(summary, corporationID, stationID)
    .filter(item => wanted.has(item.typeID));
}

function assertPopulationCeiling(summary) {
  assert.ok(summary.actorCount <= summary.meta.target,
    `population ${summary.actorCount} exceeded ${summary.meta.target}`);
}

function assertNoGenesisGrant(summary, actor) {
  assert.equal(operation(summary, actor.corporationID,
    `pilot-genesis:${actor.actorID}`), null,
  `${actor.actorID} received a second three-copy genesis grant`);
}

function assertManifestEqual(actual, expected, message) {
  assert.deepEqual(normalizeItems(actual), normalizeItems(expected), message);
}

test("retirement custody and replacement activation recover once across persisted process boundaries",
  { skip }, context => {
    deadline = performance.now() + Math.max(1, laneTimeout - 5_000);
    assert.equal(run("prepare-reference").prepared, true);
    let summary = run("setup-return");
    const returnMeta = summary.meta;
    const returnRecord = retirement(summary, "return");
    assert.ok(returnRecord);
    assert.equal(returnRecord.state, "retirement_pending_busy");
    assert.ok(returnRecord.blockers.includes("flight-has-reservations-or-work"));
    assert.ok(returnRecord.blockers.includes("flight-in-encounter"));
    assert.equal(summary.cargoTotal, returnMeta.initialCargoTotal);
    assert.ok(summary.outgoing.returnFlight);
    assertPopulationCeiling(summary);

    const returnCorporationID = returnMeta.returnActors[0].corporationID;
    const returnStationID = returnMeta.returnActors[0].stationID;
    const completeReturnFits = addItems(...returnMeta.returnActors.map(row => row.fitItems));
    const survivingReturnItems = addItems(
      ...returnMeta.returnActors.map(row => row.survivingItems),
    );
    const missingReturnItems = addItems(...returnMeta.returnActors.map(row => row.missingItems));
    assert.ok(missingReturnItems.length > 0);
    for (const actor of returnMeta.returnActors) {
      assert.equal(operation(summary, actor.corporationID, actor.issueToken).status, "issued");
      assertManifestEqual(
        operation(summary, actor.corporationID, `pilot-genesis:${actor.actorID}`).items,
        multiplyItems(actor.fitItems, 3),
        `${actor.actorID} initial grant did not contain exactly three complete fits`,
      );
    }
    assertManifestEqual(
      relevantBaseItems(summary, returnCorporationID, returnStationID,
        completeReturnFits.map(item => item.typeID)),
      multiplyItems(completeReturnFits, 2),
      "the selected flight did not begin with two complete spares per pilot",
    );

    summary = run("progress-work");
    assert.equal(retirement(summary, "return").state, "retirement_pending_busy");
    assert.equal(summary.cargoTotal, returnMeta.initialCargoTotal);
    assert.equal(summary.actionEvidence.retirementWork.lastActiveRowsVisited, 1,
      "the real persisted pass did not use the one-row active retirement index");
    assert.ok(summary.outgoing.returnActors.every(Boolean));
    assert.ok(summary.outgoing.returnActors.every(actor => actor.activeJourney));
    assert.ok(summary.outgoing.returnActors.every(actor => actor.researchReservation));

    summary = run("clear-work");
    assert.equal(summary.cargoTotal, 0);
    assert.equal(retirement(summary, "return").otherCustodyReceipt.cargoItems[0].quantity,
      returnMeta.initialCargoTotal);
    assert.ok(summary.outgoing.returnActors.every(actor =>
      !actor.activeJourney && !actor.researchReservation));

    summary = run("progress-route");
    assert.equal(retirement(summary, "return").state, "returning_to_base");
    assert.equal(retirement(summary, "return").returnStationID, returnMeta.returnHomeStationID);
    assert.equal(summary.outgoing.returnFlight.currentNodeIndex, 0);
    for (const actor of returnMeta.returnActors) {
      assert.equal(operation(summary, actor.corporationID, actor.issueToken).status, "issued",
        "remote docking credited an issued package before the legal return berth");
    }

    summary = run("arrive-return");
    assert.equal(summary.outgoing.returnFlight.currentSystemID,
      summary.outgoing.returnFlight.dynamicRouteSpec.systemIDs.at(-1));

    summary = run("fail-return");
    assert.equal(retirement(summary, "return").state, "custody_settlement_pending");
    assert.deepEqual(retirement(summary, "return").blockers, ["INJECTED_RETURN_FAILURE"]);
    assert.deepEqual(retirement(summary, "return").replacement.actorIDs, []);
    assert.ok(summary.outgoing.returnFlight);
    assertManifestEqual(
      relevantBaseItems(summary, returnCorporationID, returnStationID,
        completeReturnFits.map(item => item.typeID)),
      multiplyItems(completeReturnFits, 2),
      "a failed return consumed unrelated complete spare stock",
    );

    summary = run("consume-spares");
    for (const actor of returnMeta.returnActors) {
      for (let index = 1; index <= 2; index += 1) {
        const token = `fixture-spare-loss:${actor.actorID}:${index}`;
        assert.equal(operation(summary, actor.corporationID, token).status, "lost");
        assert.equal(factionReceipts(summary, token, "lost").length, 1);
      }
    }
    assertManifestEqual(
      relevantBaseItems(summary, returnCorporationID, returnStationID,
        completeReturnFits.map(item => item.typeID)),
      [],
      "the fixture did not exhaust both complete spare fits",
    );

    run("return-ledger-crash", { crash: true });
    summary = inspect();
    assert.notEqual(retirement(summary, "return").state, "equipment_returned",
      "the universe claimed completion across the injected failed state fence");
    assert.deepEqual(retirement(summary, "return").replacement.actorIDs, []);
    for (const actor of returnMeta.returnActors) {
      const issued = operation(summary, actor.corporationID, actor.issueToken);
      assert.equal(issued.status, "returned");
      assertManifestEqual(issued.returnSettlement.items, actor.survivingItems);
      assertManifestEqual(issued.returnSettlement.missingItems, actor.missingItems);
      assert.equal(factionReceipts(summary, actor.issueToken, "returned").length, 1);
    }
    assertManifestEqual(
      relevantBaseItems(summary, returnCorporationID, returnStationID,
        completeReturnFits.map(item => item.typeID)),
      survivingReturnItems,
      "the ledger credited more than the surviving module/ammo/drone manifest",
    );

    summary = run("return-recover");
    assert.equal(retirement(summary, "return").state, "equipment_returned");
    assert.ok(retirement(summary, "return").equipmentSettledAtMs > 0);
    for (const held of retirement(summary, "return").heldEquipment) {
      const expected = returnMeta.returnActors.find(row => row.actorID === held.actorID);
      assert.equal(held.status, "returned");
      assertManifestEqual(held.survivingItems, expected.survivingItems);
      assertManifestEqual(held.missingItems, expected.missingItems);
      assert.ok(held.returnReceipt.receiptID);
      assert.equal(factionReceipts(summary, expected.issueToken, "returned").length, 1,
        "return replay created a second receipt");
    }

    run("identity-crash", { crash: true });
    summary = inspect();
    let record = retirement(summary, "return");
    assert.equal(summary.outgoing.returnFlight, null);
    assert.ok(summary.outgoing.returnActors.every(actor => actor === null));
    assert.equal(record.replacement.actorIDs.length, returnMeta.returnActorIDs.length);
    assert.equal(record.replacement.flightIDs.length, 1);
    assert.ok(summary.replacementActors.every(actor => actor.stockDrawn !== true));
    assert.ok(summary.replacementActors.every(actor => actor.stockGrantEligible === false));
    assert.ok(summary.replacementActors.every(actor =>
      actor.retirementReplacementOperationID === returnMeta.returnOperationID));
    for (const actor of summary.replacementActors) assertNoGenesisGrant(summary, actor);
    assertPopulationCeiling(summary);

    summary = run("shortage");
    record = retirement(summary, "return");
    assert.equal(record.state, "grounded_stock_shortage");
    assert.ok(record.blockers.includes("complete-fit-unavailable"));
    assert.ok(summary.canDepart.every(row => row.canDepart === false));
    assert.ok(summary.workEvaluation.every(row =>
      row.result.operational === false &&
      row.result.blocker === "RETIREMENT_REPLACEMENT_ACTIVATION_PENDING"),
    "a visible replacement awaiting stock/activation was counted as active work");
    for (const actor of summary.replacementActors) assertNoGenesisGrant(summary, actor);

    summary = run("credit-return-deficit");
    const deliveredReturnItems = summary.factionReceipts
      .filter(receipt => String(receipt.token).startsWith("fixture-return-deficit:"))
      .flatMap(receipt => receipt.items);
    assertManifestEqual(deliveredReturnItems,
      addItems(...summary.meta.returnReplacementSupplyGroups.map(group =>
        group.deliveredItems)),
    "the finite fixture delivery did not match its recorded target-fit deficits");
    for (const group of summary.meta.returnReplacementSupplyGroups) {
      assertManifestEqual(
        group.deliveredItems,
        subtractItems(group.requiredItems, group.availableBefore),
        "the fixture delivery did not cover exactly the target fit's finite deficit",
      );
    }

    run("return-draw-crash", { crash: true });
    summary = inspect();
    record = retirement(summary, "return");
    assert.equal(record.state, "grounded_stock_shortage");
    const returnDrawBoundary = summary.meta.returnDrawBoundary;
    for (const actor of summary.replacementActors) {
      const before = returnDrawBoundary.durableBefore[actor.actorID];
      const afterLedger = returnDrawBoundary.issuedBeforeCrash[actor.actorID];
      assert.equal(actor.stockDrawn === true, before.stockDrawn,
        "an issued ledger operation became a durable actor departure before checkpoint");
      assert.equal(actor.stockReservationID || null, before.stockReservationID);
      assert.equal(afterLedger.stockDrawn, true,
        "the finite delivery did not issue every actor before the injected crash");
      assert.ok(afterLedger.stockReservationID);
    }
    for (const actor of summary.replacementActors) {
      const token = returnDrawBoundary.issuedBeforeCrash[actor.actorID].stockReservationID;
      assert.equal(operation(summary, actor.corporationID, token).status, "issued");
      assert.equal(factionReceipts(summary, token, "issued").length, 1);
      assertNoGenesisGrant(summary, actor);
    }

    summary = run("return-draw-recover");
    assert.ok(summary.replacementActors.every(actor =>
      actor.stockDrawn === true && actor.stockReservationID));
    assert.ok(summary.canDepart.every(row => row.canDepart === true));
    assert.ok(summary.workEvaluation.every(row =>
      row.result.operational === false &&
      row.result.blocker === "RETIREMENT_REPLACEMENT_ACTIVATION_PENDING"),
    "a fully issued but unfenced replacement was counted as active work");
    for (const actor of summary.replacementActors) {
      assert.equal(factionReceipts(summary, actor.stockReservationID, "issued").length, 1,
        "the state replay issued a second fit");
    }

    run("activation-crash", { crash: true });
    summary = inspect();
    assert.notEqual(retirement(summary, "return").state, "replacement_activated");
    assert.ok(summary.workEvaluation.every(row =>
      row.result.blocker === "RETIREMENT_REPLACEMENT_ACTIVATION_PENDING"));

    summary = run("activate-return");
    record = retirement(summary, "return");
    assert.equal(record.state, "replacement_activated");
    assert.equal(record.replacement.status, "activated");
    assert.ok(summary.canDepart.every(row => row.canDepart === true));
    const activatedReturnActorIDs = record.replacement.actorIDs.slice().sort();
    const activatedReturnFlightIDs = record.replacement.flightIDs.slice().sort();
    for (const actor of summary.replacementActors) assertNoGenesisGrant(summary, actor);
    assertLedgerConservation(summary,
      "return fixture ledger sources did not reconcile with balances, custody and losses");

    const beforeStableActors = summary.allActorIDs;
    const beforeStableFlights = summary.allFlightIDs;
    summary = run("stable-reconcile");
    record = retirement(summary, "return");
    assert.equal(record.state, "replacement_activated");
    assert.deepEqual(record.replacement.actorIDs.slice().sort(), activatedReturnActorIDs);
    assert.deepEqual(record.replacement.flightIDs.slice().sort(), activatedReturnFlightIDs);
    assert.deepEqual(summary.allActorIDs, beforeStableActors,
      "a repeat persisted reconciliation reminted an identity");
    assert.deepEqual(summary.allFlightIDs, beforeStableFlights,
      "a repeat persisted reconciliation reminted a flight");
    assertPopulationCeiling(summary);

    summary = run("setup-loss");
    const lossMeta = summary.meta;
    record = retirement(summary, "loss");
    assert.ok(record);
    assert.ok(["retirement_pending_busy", "returning_to_base"].includes(record.state));
    assert.ok(summary.outgoing.lossFlight);
    assertPopulationCeiling(summary);
    for (const actor of lossMeta.lossActors) {
      assert.equal(operation(summary, actor.corporationID, actor.issueToken).status, "issued");
    }

    summary = run("recover-stalled");
    record = retirement(summary, "loss");
    assert.equal(record.equipmentSettledAtMs, 0);
    assert.ok(summary.outgoing.lossFlight);
    assert.equal(summary.demands.length, 0);
    for (const actor of lossMeta.lossActors) {
      assert.equal(operation(summary, actor.corporationID, actor.issueToken).status, "issued",
        "a stalled intact journey manufactured a loss");
      assert.equal(factionReceipts(summary, actor.issueToken, "lost").length, 0);
    }

    run("loss-ledger-crash", { crash: true });
    summary = inspect();
    record = retirement(summary, "loss");
    assert.equal(record.equipmentSettledAtMs, 0);
    assert.equal(summary.demands.length, 0);
    assert.ok(summary.outgoing.lossFlight);
    for (const actor of lossMeta.lossActors) {
      assert.equal(operation(summary, actor.corporationID, actor.issueToken).status, "lost");
      assert.equal(factionReceipts(summary, actor.issueToken, "lost").length, 1);
    }

    run("loss-demand-crash", { crash: true });
    summary = inspect();
    record = retirement(summary, "loss");
    assert.equal(record.equipmentSettledAtMs, 0);
    assert.equal(summary.demands.length, lossMeta.lossActors.length);
    for (const actor of lossMeta.lossActors) {
      const demand = summary.demands.find(row => row.actorID === actor.actorID);
      assert.ok(demand);
      assert.equal(demand.status, "pending");
      assertManifestEqual(demand.requirements, actor.fitItems,
        `${actor.actorID} demand was not the exact lost complete package`);
      assert.equal(factionReceipts(summary, actor.issueToken, "lost").length, 1);
    }

    summary = run("loss-recover");
    record = retirement(summary, "loss");
    // internal-docs/DECISIONS-queue-20261002.md, Capsuleer respawn rule/design
    // (owner, 3 Oct): retiring pilots also clone, take finite fits and return.
    // Their original identities remain until that custody is returned durably.
    assert.equal(record.state, "retirement_pending_busy");
    assert.equal(record.equipmentSettledAtMs, 0);
    assert.equal(record.replacement.supplyDemandIDs.length, lossMeta.lossActors.length);
    assert.equal(new Set(record.replacement.supplyDemandIDs).size,
      record.replacement.supplyDemandIDs.length);
    assert.ok(record.heldEquipment.every(held =>
      held.status === "confirmed_lost" && held.lossReceipt && held.lossReceipt.receiptID));
    assert.equal(summary.demands.length, lossMeta.lossActors.length,
      "loss recovery duplicated a durable demand");
    for (const actor of lossMeta.lossActors) {
      assert.equal(factionReceipts(summary, actor.issueToken, "lost").length, 1,
        "loss recovery duplicated a ledger receipt");
      assert.equal(summary.lossRecoveries[actor.actorID].phase, "home");
    }

    summary = run("loss-release");
    record = retirement(summary, "loss");
    assert.ok(summary.outgoing.lossFlight);
    assert.ok(summary.outgoing.lossActors.every(actor => actor && actor.stockDrawn === false));
    assert.equal(record.state, "retirement_pending_busy");
    assert.deepEqual(record.replacement.actorIDs, [], "a waiting clone cannot be replaced by a new identity");
    assert.deepEqual(record.replacement.flightIDs, []);
    assert.equal(record.replacement.supplyDemandIDs.length, lossMeta.lossActors.length,
      "the clone wait erased the #242 demand IDs");
    assertPopulationCeiling(summary);

    run("loss-demand-credit-crash", { crash: true });
    summary = inspect();
    for (const demand of summary.demands) {
      assert.equal(demand.status, "pending");
      assert.equal(Number(demand.stockCreditedAtMs || 0), 0);
      const token = `replacement:${demand.demandID}:${demand.createdAtMs}`;
      assert.equal(operation(summary, demand.corporationID, token).status, "credited");
      assert.equal(factionReceipts(summary, token, "credited").length, 1);
    }

    summary = run("loss-demand-credit-recover");
    for (const demand of summary.demands) {
      assert.equal(demand.status, "fulfilled");
      assert.ok(demand.stockCreditedAtMs > 0);
      const token = `replacement:${demand.demandID}:${demand.createdAtMs}`;
      assert.equal(factionReceipts(summary, token, "credited").length, 1,
        "#242 demand settlement replay created a second stock credit");
    }

    summary = run("loss-clone-return");
    for (const actor of summary.outgoing.lossActors) {
      const recovery = summary.lossRecoveries[actor.actorID];
      assert.equal(recovery.phase, "complete");
      assert.equal(actor.stockDrawn, true);
      assert.notEqual(actor.stockReservationID, recovery.lostIssueToken);
      assert.equal(operation(summary, actor.corporationID, actor.stockReservationID).status, "issued");
      assert.equal(factionReceipts(summary, actor.stockReservationID, "issued").length, 1);
      assert.equal(factionReceipts(summary, recovery.lostIssueToken, "lost").length, 1);
    }
    summary = run("loss-return");
    record = retirement(summary, "loss");
    assert.equal(record.state, "equipment_returned", JSON.stringify({
      blockers: record.blockers, progress: summary.actionEvidence,
      actors: summary.outgoing.lossActors.map(actor => ({ actorID: actor.actorID,
        activeJourney: actor.activeJourney, capsuleerRecovery: actor.capsuleerRecovery,
        capsuleerDetached: actor.capsuleerDetached })), flight: summary.outgoing.lossFlight,
    }));
    assert.ok(record.equipmentSettledAtMs > 0);
    assert.ok(record.heldEquipment.every(held => held.status === "returned" && held.returnReceipt?.receiptID));
    assert.deepEqual(summary.outgoing.lossFlight.replacementDemandIDs, [],
      "retirement must own the loss demands after its clones board new held fits");
    assert.equal(record.replacement.supplyDemandIDs.length, lossMeta.lossActors.length);
    assert.ok(summary.outgoing.lossActors.every(actor => actor !== null));
    // Returned finite clone fits cover this replacement. Keep the same safety
    // assertions by crashing before activation is saved, rather than expecting
    // a shortage after the owner-approved clone-and-return sequence.
    run("loss-release-activation-crash", { crash: true });
    summary = inspect();
    record = retirement(summary, "loss");
    assert.equal(summary.outgoing.lossFlight, null);
    assert.ok(summary.outgoing.lossActors.every(actor => actor === null));
    assert.equal(record.state, "replacement_demand_pending");
    assert.equal(record.replacement.supplyDemandIDs.length, lossMeta.lossActors.length,
      "replacement identity creation erased the #242 demand IDs");
    const pendingLossFlightIDs = new Set(record.replacement.flightIDs);
    const pendingLossActorIDs = new Set(record.replacement.actorIDs);
    const pendingLossDepartures = summary.canDepart.filter(row => pendingLossFlightIDs.has(row.flightID));
    const pendingLossWork = summary.workEvaluation.filter(row => pendingLossActorIDs.has(row.actorID));
    assert.equal(pendingLossDepartures.length, record.replacement.flightIDs.length);
    assert.equal(pendingLossWork.length, record.replacement.actorIDs.length);
    assert.ok(pendingLossDepartures.every(row => row.canDepart === false));
    assert.ok(pendingLossWork.every(row => row.result.operational === false &&
      row.result.blocker === "RETIREMENT_REPLACEMENT_ACTIVATION_PENDING"));
    for (const actor of summary.replacementActors.filter(row =>
      row.retirementReplacementOperationID === lossMeta.lossOperationID)) {
      assert.equal(actor.stockGrantEligible, false);
      assertNoGenesisGrant(summary, actor);
    }
    assertPopulationCeiling(summary);

    summary = run("loss-draw");
    record = retirement(summary, "loss");
    assert.equal(record.state, "replacement_demand_pending");
    const lossReplacementActors = summary.replacementActors.filter(row =>
      row.retirementReplacementOperationID === lossMeta.lossOperationID);
    assert.equal(lossReplacementActors.length, record.replacement.actorIDs.length);
    assert.ok(lossReplacementActors.length > 0);
    assert.ok(lossReplacementActors.every(actor =>
      actor.stockDrawn === true && actor.stockReservationID));
    for (const actor of lossReplacementActors) {
      assertNoGenesisGrant(summary, actor);
      assert.equal(factionReceipts(summary, actor.stockReservationID, "issued").length, 1);
    }

    summary = run("credit-loss-target-deficit");
    const deliveredLossTargetItems = summary.factionReceipts
      .filter(receipt => String(receipt.token).startsWith("fixture-loss-target-deficit:"))
      .flatMap(receipt => receipt.items);
    assertManifestEqual(deliveredLossTargetItems,
      addItems(...summary.meta.lossReplacementSupplyGroups.map(group =>
        group.deliveredItems)),
    "the finite loss-replacement delivery did not match its recorded target-fit deficits");
    assert.deepEqual(deliveredLossTargetItems, [],
      "the returned clone fits already fund these replacements; no extra delivery is needed");
    for (const group of summary.meta.lossReplacementSupplyGroups) {
      assertManifestEqual(
        group.deliveredItems,
        subtractItems(group.requiredItems, group.availableBefore),
        "the #242 lost-package credit plus target delivery did not cover the exact replacement fit",
      );
    }

    summary = run("activate-loss");
    record = retirement(summary, "loss");
    assert.equal(record.state, "replacement_activated");
    assert.equal(record.replacement.supplyDemandIDs.length, lossMeta.lossActors.length);
    assert.ok(summary.canDepart.filter(row =>
      record.replacement.flightIDs.includes(row.flightID)).every(row => row.canDepart));
    for (const actor of summary.replacementActors.filter(row =>
      row.retirementReplacementOperationID === lossMeta.lossOperationID)) {
      assertNoGenesisGrant(summary, actor);
    }
    for (const actor of lossMeta.lossActors) {
      const demand = summary.demands.find(row => row.actorID === actor.actorID);
      assertManifestEqual(demand.requirements, actor.fitItems);
      assert.equal(factionReceipts(summary, actor.issueToken, "lost").length, 1);
    }
    const finalConservation = assertLedgerConservation(summary,
      "final return/loss ledger sources did not reconcile with balances, custody and losses");
    assertPopulationCeiling(summary);
    context.diagnostic(`CONSERVATION_RECEIPTS=${JSON.stringify({
      operationIDs: {
        returned: returnMeta.returnOperationID,
        lost: lossMeta.lossOperationID,
      },
      conservation: finalConservation,
      receipts: summary.factionReceipts.map(receipt => ({
        receiptID: receipt.receiptID,
        token: receipt.token,
        kind: receipt.kind,
        corporationID: receipt.corporationID,
        stationID: receipt.stationID,
        actorID: receipt.actorID,
        items: receipt.items,
        missingItems: receipt.missingItems || [],
      })),
      demands: summary.demands.map(demand => ({
        demandID: demand.demandID,
        actorID: demand.actorID,
        status: demand.status,
        requirements: demand.requirements,
      })),
      replacements: Object.values(summary.retirements).map(row => ({
        operationID: row.operationID,
        state: row.state,
        actorIDs: row.replacement.actorIDs,
        flightIDs: row.replacement.flightIDs,
        supplyDemandIDs: row.replacement.supplyDemandIDs,
      })),
    })}`);
  });

// Pure R5 negative controls; no world, stock, or SDE lookup is needed.
test("R5 optional drone issues reject excess and foreign drone types", () => {
  const optionalDrones = require("../src/_secondary/deploymentDroneShortage");
  const droneBay = [{ typeID: 2454, quantity: 5 }, { typeID: 10246, quantity: 5 }];
  const fit = [{ typeID: 2046, quantity: 1 }, ...droneBay];
  const tooMany = fit.map(item => ({ ...item, quantity: item.quantity + (item.typeID === 2454 ? 1 : 0) }));
  assert.equal(optionalDrones.matches(droneBay, fit, tooMany), false,
    "one drone above the fit is refused");
  assert.equal(optionalDrones.matches(droneBay, fit, [...fit, { typeID: 2456, quantity: 1 }]), false,
    "a foreign drone type is refused");
});

test("the standalone fixture budget is the world lane's per-test timeout, not a private copy", () => {
  assert.equal(WORLD_LANE_TEST_TIMEOUT_MS, 300_000);
  // `node --test` always passes --test-timeout=0 to the file; only a positive flag is an explicit budget.
  const explicit = Number(process.execArgv.find(arg => arg.startsWith("--test-timeout="))?.split("=")[1]) > 0;
  assert.ok(explicit || laneTimeout === WORLD_LANE_TEST_TIMEOUT_MS,
    `standalone budget ${laneTimeout} ms is shorter than the lane's ${WORLD_LANE_TEST_TIMEOUT_MS} ms`);
});
