require("./helpers/testEnv")();
// Item volumes come from reference data; without it the volume is 0 and only
// the counting is checked.
const referenceData = require("./helpers/referenceData").linkReferenceData();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// LU Monitor's "Ore mined" for a hired crew: the mining fleet reports ore its
// miners take from a rock through the onOreMined option, and the hireling
// runtime batches that onto contract.statistics.oreMinedM3.

const repoRoot = path.join(__dirname, "..", "..");
const ops = require("../src/services/mining/miningNpcOperations");
const { getDefaultOreCustodyService, ORE_ORIGIN } = require("../src/services/mining/miningOreCustody");
const { resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");
const {
  createContractService,
} = require(path.join(repoRoot, "server/src/services/industrialHirelings/industrialHirelingContracts"));
const {
  createIndustrialHirelingRuntime,
} = require(path.join(repoRoot, "server/src/services/industrialHirelings/industrialHirelingRuntime"));

const SYSTEM_ID = 30000140;
const VELDSPAR = 1230;

function hull(itemID) {
  return { itemID, typeID: 32880, transient: true, nativeCargoItems: [] };
}

test("a fleet's miners report ore taken from a rock, and only that", () => {
  const events = [];
  const miner = hull(81_001);
  const hauler = hull(81_002);
  const stranger = hull(81_003);
  const fleet = ops._testing.createMiningFleetRecord({
    systemID: SYSTEM_ID,
    source: "industrial_mining_crew",
    operatorKind: "industrial_hireling",
    operatorID: "ore-mined-test",
    minerEntityIDs: [miner.itemID],
    haulerEntityIDs: [hauler.itemID],
    originAnchor: { position: { x: 1e10, y: 0, z: 0 } },
    onOreMined: (event) => events.push(event),
  });
  try {
    // Both mining paths: the custody credit and upstream's receipt-checked commit.
    ops.appendNpcMiningCargo(miner, VELDSPAR, 100);
    ops.recordCommittedNpcMiningCargo(miner, VELDSPAR, 40);
    assert.equal(events.length, 2);
    assert.deepEqual(events.map((event) => event.quantity), [100, 40]);
    assert.ok(events.every((event) => event.fleetID === fleet.fleetID && event.entityID === miner.itemID));
    const unitVolume = Math.max(0, Number(resolveItemByTypeID(VELDSPAR)?.volume) || 0);
    assert.equal(events[0].volumeM3, 100 * unitVolume);
    if (referenceData.available) assert.ok(unitVolume > 0, "Veldspar has a volume");

    // A hauler emptying a jetcan moves ore; it does not mine it.
    getDefaultOreCustodyService().creditOre(hauler, VELDSPAR, 140, { origin: ORE_ORIGIN.TRANSFER });
    // A ship outside the fleet mining is not this crew's ore.
    ops.appendNpcMiningCargo(stranger, VELDSPAR, 50);
    assert.equal(events.length, 2);
  } finally {
    ops.cleanupMiningFleetSupport(null, fleet.fleetID, { unregister: true });
  }
  // A fleet that is gone hears nothing.
  ops.appendNpcMiningCargo(miner, VELDSPAR, 10);
  assert.equal(events.length, 2);
});

function createMemoryStateStore() {
  const contracts = new Map();
  let serial = 0;
  let saves = 0;
  const clone = (value) => (value == null ? null : JSON.parse(JSON.stringify(value)));
  return {
    allocateContractID(nowMs) {
      serial += 1;
      return { success: true, data: { contractID: `industrial-hireling-${serial}`, serial, allocatedAtMs: nowMs } };
    },
    getContract: (contractID) => clone(contracts.get(String(contractID))),
    getArchivedContract: () => null,
    listContracts: () => [...contracts.values()].map(clone),
    saveContract(contract) {
      saves += 1;
      contracts.set(String(contract.contractID), clone(contract));
      return { success: true, data: clone(contract) };
    },
    archiveContract: () => ({ success: false }),
    get saves() { return saves; },
  };
}

const CONFIG = {
  livingUniverseEnabled: true,
  industrialHirelingsEnabled: true,
  industrialHirelingsMiningEnabled: true,
  industrialHirelingsHaulingEnabled: true,
  industrialMiningCrewsEnabled: true,
  industrialHirelingsRemoteSitesEnabled: true,
  industrialHirelingsMaxActivePerCharacter: 4,
};

function createService(store) {
  return createContractService({
    config: CONFIG,
    stateStore: store,
    siteCatalog: {
      validateSite: () => ({ success: false, errorMsg: "INDUSTRIAL_HIRELING_SITE_NOT_FOUND" }),
      describeSite: () => null,
      describeSystem: (systemID) => ({ systemID, systemName: "System", security: 0.8, securityClass: "highsec" }),
    },
    navigationTopology: {
      getStationSolarSystemID: (stationID) => (Number(stationID) === 100 ? 1 : 0),
      getShortestPath: (from, to) => (Number(from) === Number(to) ? [Number(from)] : [Number(from), Number(to)]),
    },
  });
}

test("a crew's mined ore is saved in batches, once, and survives a reload", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const hired = service.hire({
    crewTypeID: "venture_crew",
    ownerCharacterID: 42,
    homeStationID: 100,
    currentSystemID: 1,
  }, 5_000);
  assert.equal(hired.success, true, hired.errorMsg);
  const contract = hired.data;
  assert.equal(contract.statistics.oreMinedM3, 0);

  const runtime = createIndustrialHirelingRuntime({
    config: CONFIG,
    contractService: service,
    miningOperations: {},
    spaceRuntime: { scenes: new Map() },
    cargoCustody: {},
  });
  const onOreMined = runtime.buildOreMined(contract);
  const oreMined = () => store.getContract(contract.contractID).statistics.oreMinedM3;

  const savesBefore = store.saves;
  onOreMined({ volumeM3: 50 });
  onOreMined({ volumeM3: 25 });
  assert.equal(store.saves, savesBefore, "a mining cycle does not write the store");
  assert.equal(oreMined(), 0);

  assert.equal(runtime.flushPendingOreMined(100_000), 1);
  assert.equal(oreMined(), 75);

  onOreMined({ volumeM3: 10 });
  assert.equal(runtime.flushPendingOreMined(110_000), 0, "inside the interval nothing is written");
  assert.equal(oreMined(), 75);
  assert.equal(runtime.flushPendingOreMined(160_000), 1);
  assert.equal(oreMined(), 85);

  // A pass with nothing pending does not restart the interval.
  runtime.flushPendingOreMined(165_000);
  onOreMined({ volumeM3: 3 });
  assert.equal(runtime.flushPendingOreMined(170_000), 0);
  assert.equal(runtime.flushPendingOreMined(220_000), 1);
  assert.equal(oreMined(), 88);

  // Nothing pending: another pass, forced or not, adds nothing.
  runtime.flushPendingOreMined(500_000);
  runtime.flushPendingOreMined(500_001, { force: true });
  assert.equal(oreMined(), 88);

  // The crew leaving space writes what it mined since the last pass.
  onOreMined({ volumeM3: 5 });
  runtime.flushPendingOreMined(500_002, { contractID: contract.contractID, force: true });
  assert.equal(oreMined(), 93);

  // A fresh service over the same store (a restart) reads the saved figure.
  assert.equal(createService(store).listForCharacter(42).data.contracts
    .find((entry) => entry.contractID === contract.contractID).statistics.oreMinedM3, 93);
});

test("a crew's fleet deliveries count as cargo hauled, once", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const hired = service.hire({
    crewTypeID: "venture_crew",
    ownerCharacterID: 42,
    homeStationID: 100,
    currentSystemID: 1,
  }, 5_000);
  assert.equal(hired.success, true, hired.errorMsg);
  const contractID = hired.data.contractID;
  const hauled = () => store.getContract(contractID).statistics.cargoHauledM3;

  service.recordOreDeliveries({ contractID, fleetKey: "7:1", fleetDeliveredM3: 300 }, 10_000);
  assert.equal(hauled(), 300);
  service.recordOreDeliveries({ contractID, fleetKey: "7:1", fleetDeliveredM3: 300 }, 15_000);
  assert.equal(hauled(), 300, "the same fleet total is not counted again");
  service.recordOreDeliveries({ contractID, fleetKey: "7:1", fleetDeliveredM3: 450 }, 20_000);
  assert.equal(hauled(), 450);
  // A respawned fleet starts its own total from zero.
  service.recordOreDeliveries({ contractID, fleetKey: "9:2", fleetDeliveredM3: 100 }, 25_000);
  assert.equal(hauled(), 550);
});
