"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("a fresh world has legal barge miners and whole ice-capable wings for all nine factions; kit receipts survive restart", { skip }, () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const resolveDeploymentFit = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(require("../src/space/npc/npcData"));
  let runtime = createLivingUniverseRuntime();
  const now = Date.now();
  let state = runtime.plan.buildPopulationPlan(1000, now);
  runtime._testing.setRuntimeStateForTest(state, now);
  let ledger = runtime.machines.getCorporationStockLedger();
  ledger.factionAccess.configure(state);
  const stock = runtime.machines.ensureCorporationStockGenesis(state, now);
  assert.equal(stock.deficits, 0, JSON.stringify(stock));
  assert.ok(stock.kitsGranted > 0);
  const actors = Object.values(state.actors);
  for (const actor of actors.filter(row => row.role === "miner")) {
    assert.equal(actor.doctrineID, actor.miningFits.ore.doctrineID);
    const fit = resolveDeploymentFit(actor);
    assert.ok(fit, actor.actorID);
    assert.equal(Boolean(actor.miningFits.ice), actor.skillTier !== "entry");
    assert.ok(actor.miningFits.gas);
  }
  const qualified = new Map(); let selectedWing = null;
  for (const flight of Object.values(state.flights).filter(row => row.family === "miner")) {
    const crew = flight.actorIDs.map(id => state.actors[id]);
    if (crew.some(actor => !actor.miningFits?.ice)) continue;
    const ready = runtime.machines.miningRefits.check(crew, flight.homeStationID, "ice");
    if (!ready.success) continue;
    selectedWing ||= flight;
    qualified.set(flight.homeFactionID, (qualified.get(flight.homeFactionID) || 0) + 1);
  }
  assert.equal(qualified.size, 9, JSON.stringify([...qualified]));
  for (const family of ["ice", "gas"]) {
    assert.equal(runtime.machines.miningRefits.refitWing(selectedWing, family, now + 10).success, true);
    assert.ok(selectedWing.actorIDs.every(id => state.actors[id].miningFitRole === family));
    const nextOre = runtime.machines.relocateMinerFlightToDutyRoute(selectedWing.flightID,
      selectedWing.routeID, "next-ore-task", now + 11);
    assert.equal(nextOre.success, true, JSON.stringify(nextOre));
    assert.ok(selectedWing.actorIDs.every(id => state.actors[id].miningFitRole === "ore"));
    assert.equal(Boolean(selectedWing.missionJourney), false, "gas preparation creates no gas trip");
  }
  const permissions = runtime.inspect.getPilotProductionUsage();
  for (const actor of actors.filter(row => row.role === "miner")) {
    for (const pointer of Object.values(actor.miningFits)) {
      for (const item of resolveDeploymentFit({ ...actor, ...pointer }).items) {
        assert.equal(permissions.has(actor.factionID, item.typeID), true, `${actor.factionID}:${item.typeID}`);
      }
    }
  }
  const before = ledger.factionResources.listBalances();
  assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(store.flushDurably().success, true);
  const loaded = store.readState();
  assert.deepEqual(loaded.miningKitMigration, state.miningKitMigration);
  const restarted = createLivingUniverseRuntime();
  restarted._testing.setRuntimeStateForTest(loaded, now + 1);
  restarted.machines.getCorporationStockLedger().factionAccess.configure(loaded);
  const replay = restarted.machines.ensureCorporationStockGenesis(loaded, now + 1);
  assert.equal(replay.kitsGranted, 0); assert.equal(replay.granted, 0);
  assert.deepEqual(restarted.machines.getCorporationStockLedger().factionResources.listBalances(), before);

  // Drive the actual runtime boarding port, not a mocked board callback. The
  // fixture supplies one finite factory output before each active-task loss;
  // recovery may spend it, but never repeat the initial equipment allocation.
  runtime = restarted; state = loaded; ledger = runtime.machines.getCorporationStockLedger();
  const wingID = selectedWing.flightID;
  const kitReceipts = () => ledger.factionResources.listCustody()
    .filter(row => row.authority === "living-universe-mining-kits");
  const initialKits = kitReceipts();
  for (const family of ["ice", "gas"]) for (const role of ["miner", "mining_support"]) for (const status of ["mining", "returning"]) {
    const wing = state.flights[wingID];
    const operationKey = family === "gas" ? "gasExpedition" : "knownSpaceIceExpedition";
    delete wing[operationKey];
    delete wing.missionID;
    assert.equal(runtime.machines.miningRefits.refitWing(wing, family, now + 100).success, true);
    const actor = wing.actorIDs.map(id => state.actors[id]).find(row => row.role === role);
    assert.ok(actor, role);
    const slot = actor.actorID, lostToken = actor.stockReservationID;
    actor.pilot ||= { characterID: role === "miner" ? 990252001 : 990252002, characterName: `Multi-role ${role}` };
    const identity = structuredClone(actor.pilot);
    // The extra gas deaths exceed the world's two starting ore spares. Supply
    // explicit finite factory output; the recovery owner still grants nothing.
    if (family === "gas") {
      const oreActor = { ...actor, ...actor.miningFits.ore, miningFitRole: "ore" };
      const oreFit = resolveDeploymentFit(oreActor, oreActor.shipTypeID);
      assert.ok(oreFit?.items?.length);
      assert.equal(ledger.deployments.credit({ corporationID: actor.corporationID,
        stationID: actor.homeStationID, token: `fixture-factory-ore:${family}:${slot}:${status}`,
        authority: "manufacturing", items: oreFit.items }).success, true);
    }
    const kit = require("../src/_secondary/multiRoleMiningFits").kitItems(actor, family, resolveDeploymentFit);
    if (kit.length) assert.equal(ledger.deployments.credit({ corporationID: actor.corporationID,
      stationID: actor.homeStationID, token: `fixture-factory:${family}:${slot}:${status}`, authority: "manufacturing",
      items: kit }).success, true);
    wing[operationKey] = { ownerID: `respawn:${family}:${slot}:${status}`, status };
    const loss = runtime.capsuleers.lose(actor, "physical", {
      lossID: `respawn:${family}:${slot}:${status}`, nowMs: now + 101, systemID: actor.homeSystemID });
    assert.equal(loss.success, true, JSON.stringify(loss));
    assert.equal(ledger.deployments.getIssue(actor.corporationID, lostToken).status, "lost");
    assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
    assert.equal(store.flushDurably().success, true);
    state = store.readState({ strict: true });
    runtime = createLivingUniverseRuntime();
    runtime._testing.setRuntimeStateForTest(state, now + 102);
    ledger = runtime.machines.getCorporationStockLedger(); ledger.factionAccess.configure(state);
    runtime.capsuleers.migrate(now + 102);
    const replacement = state.actors[slot];
    const ready = runtime.capsuleers.get(replacement).readyAtMs;
    for (let step = 0; step < 20 && replacement.capsuleerRecovery; step++) {
      runtime.capsuleers.tick(ready + step * 60000 + 1, { budgetMs: 1000 });
    }
    assert.equal(replacement.stockDrawn, true, JSON.stringify(runtime.capsuleers.get(replacement)));
    assert.equal(replacement.miningFitRole, status === "mining" ? family : "ore");
    assert.deepEqual(replacement.pilot, identity);
    assert.equal(runtime.capsuleers.get(replacement).phase, "complete");
    assert.equal(Boolean(replacement.capsuleerDetached), status === "returning");
    assert.deepEqual(kitReceipts(), initialKits, "casualty/restart never grants another kit");
    delete state.flights[wingID][operationKey];
    delete replacement.capsuleerDetached;
  }
});
