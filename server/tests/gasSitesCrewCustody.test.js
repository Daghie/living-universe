"use strict";
require("./helpers/testEnv")();
const referenceData = require("./helpers/referenceData").linkReferenceData();

// A hired gas crew's hull is a gas site recipient (_secondary/gasSites
// bindCrewCustody, services/industrialHirelings/industrialHirelingGasCustody):
// LU pilots are asked first, then crews; a crew custody record carries kind
// "crew" and its grant and retire go to the crew adapter. The durable case runs
// the real native NPC cargo store, so the gas is in the hull's hold on disk.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createGasSites } = require("../src/_secondary/gasSites");
const { createGasCrewCustody } = require("../src/services/industrialHirelings/industrialHirelingGasCustody");

const FULLERITE_C50 = 30370;
const CLOUD = 77;
const clone = (value) => structuredClone(value);

function fakeEngine(instance) {
  return {
    dungeonRuntime: {
      getInstance: () => clone(instance),
      mergeSpawnState(id, patch) { instance.spawnState = { ...instance.spawnState, ...clone(patch) }; },
      listActiveInstancesBySystem: () => [clone(instance)],
    },
    dungeonAuthority: { getTemplateByID: () => ({ resolvedName: "Reservoir", populationHints: {} }) },
    dungeonUniverseSiteService: {
      listGasCloudDescriptors: (row) => [{ cloudID: CLOUD, typeID: FULLERITE_C50, originalQuantity: 1000,
        remainingQuantity: row.spawnState?.miningRockRemainingByID?.[CLOUD] ?? 1000 }],
    },
    itemStore: {},
  };
}

function gasInstance() {
  return { instanceID: 5, solarSystemID: 30000142, siteFamily: "gas", siteKind: "anomaly", templateID: "t",
    siteKey: "sceneanomalysite:30000142:5", lifecycleState: "active",
    runtimeFlags: { universeSeeded: true, universePersistent: true },
    metadata: { siteID: 9100005 }, spawnState: {}, position: { x: 1, y: 2, z: 3 },
    timers: { createdAtMs: 0, expiresAtMs: 9e15 } };
}

test("recipient chain: an LU pilot's adapter answers first, a crew's only for hulls it does not take", () => {
  const sites = createGasSites(fakeEngine(gasInstance()));
  const asked = [];
  sites.bindNpcCustody({ recipient: (entity) => { asked.push("lu"); return entity.itemID === 1 ? { actorID: "a" } : null; } });
  assert.equal(sites.npcRecipient({ itemID: 2 }, FULLERITE_C50, 0), null, "no crew adapter bound yet");
  sites.bindCrewCustody({ recipient: (entity) => { asked.push("crew"); return entity.itemID === 2 ? { kind: "crew", entityID: 2 } : null; } });
  assert.deepEqual(sites.npcRecipient({ itemID: 1 }, FULLERITE_C50, 0), { actorID: "a" });
  assert.deepEqual(sites.npcRecipient({ itemID: 2 }, FULLERITE_C50, 0), { kind: "crew", entityID: 2 });
  assert.equal(sites.npcRecipient({ itemID: 3 }, FULLERITE_C50, 0), null);
  assert.deepEqual(asked, ["lu", "lu", "lu", "crew", "lu", "crew"]);
});

test("grant and retire dispatch on kind: crew records to the crew adapter, kindless ones to LU's", () => {
  const instance = gasInstance();
  const sites = createGasSites(fakeEngine(instance));
  const calls = [];
  sites.bindNpcCustody({
    grant: (pending) => { calls.push(["lu-grant", pending.receiptKey]); return { success: true, durable: true }; },
    retire: (key) => { calls.push(["lu-retire", key]); return { success: true, durable: true }; },
  });
  sites.bindCrewCustody({
    grant: (pending) => { calls.push(["crew-grant", pending.receiptKey]); return { success: true, durable: true }; },
    retire: (key) => { calls.push(["crew-retire", key]); return { success: true, durable: true }; },
  });
  const transfer = (custody, before) => sites.transfer({ custody, instanceID: 5, cloudID: CLOUD, before, debit: 10,
    quantity: 10, typeID: FULLERITE_C50, ownerID: 0, shipID: 1, flagID: 5, nowMs: 1 });
  assert.equal(transfer({ kind: "crew", entityID: 2 }, 1000).success, true);
  assert.equal(transfer({ actorID: "a" }, 990).success, true);
  assert.deepEqual(calls, [
    ["crew-grant", "gas:5:1"], ["crew-retire", "gas:5:1"],
    // The next transfer retires the previous receipt through its own kind first.
    ["crew-retire", "gas:5:1"], ["lu-grant", "gas:5:2"], ["lu-retire", "gas:5:2"],
  ]);
  assert.equal(instance.spawnState.miningRockRemainingByID[CLOUD], 980);
});

function crewDeps(overrides = {}) {
  const contract = { contractID: "c1", ownerCharacterID: 90000001, state: "active", order: "support_mining",
    contractKind: "mining_crew", crewTypeID: "gas_venture_crew", assignedSiteID: 9100005, assignedSystemID: 30000142 };
  return {
    fleetForEntity: (entity) => (entity.itemID === 980000000101
      ? { operatorKind: "industrial_hireling", operatorID: "c1", miningWorkerEntityIDs: [980000000101] }
      : null),
    readContract: (id) => (id === "c1" ? clone(contract) : null),
    isGasCrew: (row) => row.crewTypeID === "gas_venture_crew",
    gasSiteFor: () => ({ itemID: 9100005, clouds: [{ typeID: FULLERITE_C50 }] }),
    unitVolume: () => 1,
    freeVolumeM3: () => 500,
    ...overrides,
  };
}

test("crew recipient: a miner of an active gas crew on a gas site holding that gas, and nothing else", () => {
  const custody = createGasCrewCustody(crewDeps());
  const hull = { itemID: 980000000101, nativeNpc: true, operatorKind: "industrial_hireling" };
  assert.deepEqual(custody.recipient(hull, FULLERITE_C50, 0),
    { kind: "crew", contractID: "c1", entityID: 980000000101, ownerID: 90000001, remainingUnits: 500 });
  assert.equal(custody.recipient({ ...hull, nativeNpc: false }, FULLERITE_C50, 0), null, "a player's ship");
  assert.equal(custody.recipient({ ...hull, operatorKind: "living_universe" }, FULLERITE_C50, 0), null);
  assert.equal(custody.recipient({ ...hull, itemID: 980000000102 }, FULLERITE_C50, 0), null, "not a crew hull");
  assert.equal(custody.recipient(hull, 30375, 0), null, "a gas the site does not hold");
  for (const change of [{ state: "paused" }, { order: "standby" }, { crewTypeID: "venture_crew" }]) {
    const other = createGasCrewCustody(crewDeps({ readContract: () => ({ ...crewDeps().readContract("c1"), ...change }) }));
    assert.equal(other.recipient(hull, FULLERITE_C50, 0), null, JSON.stringify(change));
  }
  const noSite = createGasCrewCustody(crewDeps({ gasSiteFor: () => null }));
  assert.equal(noSite.recipient(hull, FULLERITE_C50, 0), null);
});

test("a crew hull's gas reaches its hold durably; a replay never adds it twice; a gone hull cancels", {
  skip: !referenceData.available && "no reference data in this tree",
}, () => {
  const store = require("../src/space/npc/nativeNpcStore");
  const npcCargo = require("../src/services/mining/npcMiningCargo");
  const database = require("../src/gameStore");
  const entityID = 980000000101;
  assert.equal(store.upsertNativeEntity({ entityID, systemID: 30000142, ownerID: 90000001,
    operatorKind: "industrial_hireling" }).success, true);
  const hull = { itemID: entityID, nativeNpc: true, transient: true, ownerID: 90000001,
    operatorKind: "industrial_hireling", nativeCargoItems: [] };
  const recorded = [];
  const custody = createGasCrewCustody(crewDeps({
    hullExists: (id) => Boolean(store.getNativeEntity(id)),
    listCargo: (id) => store.listNativeCargoForEntity(id),
    appendCargo: (entity, typeID, quantity, commandID) =>
      npcCargo.appendNpcMiningCargoWithReceipt(entity, Number(typeID), quantity, { commandID }),
    recordMined: (entity, typeID, quantity) => recorded.push([entity.itemID, typeID, quantity]),
  }));
  const instance = gasInstance();
  const sites = createGasSites(fakeEngine(instance), { crewCustody: custody });
  const holdUnits = () => store.listNativeCargoForEntity(entityID)
    .filter((row) => row.typeID === FULLERITE_C50).reduce((sum, row) => sum + row.quantity, 0);

  const cycle = (before, quantity) => {
    const recipient = sites.npcRecipient(hull, FULLERITE_C50, 0);
    assert.equal(recipient.kind, "crew");
    return sites.transfer({ custody: recipient, instanceID: 5, cloudID: CLOUD, before, debit: quantity,
      quantity, typeID: FULLERITE_C50, ownerID: 0, shipID: entityID, flagID: 5, nowMs: 10 });
  };
  assert.equal(cycle(1000, 25).success, true);
  assert.equal(holdUnits(), 25);
  assert.equal(hull.nativeCargoItems.find((row) => row.typeID === FULLERITE_C50).quantity, 25,
    "the scene entity sees its hold");
  assert.deepEqual(recorded, [[entityID, FULLERITE_C50, 25]], "counted where crew ore is counted");
  // On disk, not only in memory.
  const row = store.listNativeCargoForEntity(entityID).find((entry) => entry.typeID === FULLERITE_C50);
  const persisted = database.readPersisted("npcCargo", `/cargo/${row.cargoID}`);
  assert.equal(persisted.success, true);
  assert.equal(persisted.data.quantity, 25);

  // A pending intent found again (a crash before the site saved its new amount)
  // replays the same receipt: the hold is not credited twice.
  instance.spawnState.gasExtraction = { ...clone(instance.spawnState.gasExtractionReceipt), sequence: 1,
    receiptKey: "gas:5:1", cloudID: String(CLOUD), typeID: FULLERITE_C50, quantity: 25,
    custody: { kind: "crew", contractID: "c1", entityID, ownerID: 90000001, remainingUnits: 500 },
    before: 1000, after: 975, atMs: 10 };
  const fresh = createGasCrewCustody(crewDeps({
    hullExists: (id) => Boolean(store.getNativeEntity(id)),
    listCargo: (id) => store.listNativeCargoForEntity(id),
    appendCargo: () => assert.fail("a replayed receipt must not append again"),
    recordMined: () => assert.fail("nor count again"),
  }));
  const replaying = createGasSites(fakeEngine(instance), { crewCustody: fresh });
  const recovered = replaying.recover(5, 20);
  assert.equal(recovered.success, true);
  assert.equal(recovered.grant.cancelled, undefined);
  assert.equal(holdUnits(), 25);
  assert.equal(instance.spawnState.miningRockRemainingByID[CLOUD], 975);

  // The hull is gone (a restart retires a transient crew's hold): the grant is
  // cancelled and the cloud keeps the gas.
  instance.spawnState.gasExtraction = { sequence: 2, receiptKey: "gas:5:2", cloudID: String(CLOUD),
    typeID: FULLERITE_C50, quantity: 30,
    custody: { kind: "crew", contractID: "c1", entityID: 980000000999, ownerID: 90000001, remainingUnits: 500 },
    before: 975, after: 945, atMs: 30 };
  const gone = replaying.recover(5, 40);
  assert.equal(gone.success, true);
  assert.equal(gone.grant.cancelled, true);
  assert.equal(instance.spawnState.miningRockRemainingByID[CLOUD], 975);
});

test("in the same process a replayed crew receipt stays granted even when its hull has gone", () => {
  const custody = createGasCrewCustody(crewDeps({
    hullExists: () => true,
    listCargo: () => [],
    appendCargo: () => ({ success: true }),
    recordMined: () => {},
  }));
  const hull = { itemID: 980000000101, nativeNpc: true, operatorKind: "industrial_hireling" };
  const pending = { receiptKey: "gas:5:1", typeID: FULLERITE_C50, quantity: 10,
    custody: custody.recipient(hull, FULLERITE_C50, 0) };
  assert.deepEqual(custody.grant(pending), { success: true, durable: true });
  // Stood down meanwhile (its hold delivered): a replay must not hand the gas back to the cloud.
  const gone = createGasCrewCustody(crewDeps({ hullExists: () => false, listCargo: () => [] }));
  gone._testing.granted.add("gas:5:1");
  assert.deepEqual(gone.grant(pending), { success: true, durable: true });
});

test("after a restart a crew hull's hold is written off, never delivered, so a cancelled grant duplicates nothing", () => {
  // Why grant() may cancel for a hull the restart retired: ore custody's restore
  // writes off every hold that is not an LU pilot's.
  const { createOreCustodyService } = require("../src/services/mining/miningOreCustody");
  const crewHull = 980000000101;
  const delivered = [];
  const custody = createOreCustodyService({
    itemTypeRegistry: { resolveItemByTypeID: () => ({ volume: 10 }) },
    nativeNpcStore: { getNativeEntity: () => ({ entityID: crewHull, operatorKind: "industrial_hireling" }),
      getNativeController: () => null, allocateCargoID: () => ({ success: false }), upsertNativeCargo: () => {}, removeNativeCargo: () => {} },
    store: {
      load: () => ({ ledger: { minedUnitsByTypeID: { [FULLERITE_C50]: 25 }, outstandingUnitsByTypeID: { [FULLERITE_C50]: 25 } },
        holdingsByEntityID: { [crewHull]: { [FULLERITE_C50]: 25 } }, deliveries: [] }),
      saveLedger: () => ({ success: true }), removeHolding: () => ({ success: true }),
      saveDelivery: (row) => { delivered.push(row); return { success: true }; },
    },
    stockCredit: () => { throw new Error("a written-off hold credits nothing"); },
    logger: { warn: () => {}, info: () => {} },
  });
  custody.restoreFromStore({ nowMs: 1, reason: "process_restart" });
  const ledger = custody.getLedgerSnapshot();
  assert.equal(ledger.writtenOffUnitsByTypeID[FULLERITE_C50], 25);
  assert.equal(ledger.deliveredUnitsByTypeID[FULLERITE_C50] || 0, 0);
  assert.equal(ledger.outstandingUnitsByTypeID[FULLERITE_C50] || 0, 0);
});
