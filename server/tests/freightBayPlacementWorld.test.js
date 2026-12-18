"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");

test("every catalogue hauler materializes its frozen load in the sized native bays", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const fitting = require("../src/space/npc/governance/fittedShipProfile");
  const registry = require("../src/space/npc/governance/npcCatalogRegistry");
  const authoring = require("../src/space/npc/governance/doctrineAuthoring");
  const npcData = require("../src/space/npc/npcData");
  const npc = require("../src/space/npc/npcService"), native = require("../src/space/npc/nativeNpcService");
  const store = require("../src/space/npc/nativeNpcStore");
  const planner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");
  const profiles = new Map(npcData.listNpcProfiles().map(row =>
    [npcData.getNpcLoadout(row.loadoutID)?.governance?.doctrineID, row.profileID]));
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    marketDaemonClient: { call() { throw Error("BAY_TEST_PUBLIC_MARKET_FORBIDDEN"); } },
  });
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, 1800000000000);
  const itemStore = require("../src/services/inventory/itemStore");
  const goods = ["Veldspar", "Tritanium", "Merlin", "Antimatter Charge S", "Mechanical Parts",
    "Fullerite-C50", "Water", "Astrahus", "Helium Isotopes"].map(name => [name,
      itemStore.getInventoryItemUnitVolume({ typeID: authoring.itemTypeIDByName(name), singleton: 0 })]);
  const rows = [];
  for (const catalog of registry.listAllDoctrines()) for (const doctrine of catalog.doctrines) {
    if (!doctrine.logisticsProfile && doctrine.role !== "hauler") continue;
    const fp = fitting.resolveFittedProfile({ shipTypeID: doctrine.shipTypeID,
      modules: doctrine.modules, pilotSkills: doctrine.pilotSkills });
    for (const [name, volume] of goods) {
      const typeID = authoring.itemTypeIDByName(name);
      const good = { typeID, volume, category: "mineral", shipmentQuantity: 1 };
      const candidate = planner.chooseForFlight({}, 10, [{ factionLogistics: true, good,
        sourceStation: { stationID: 10 }, destinationStation: { stationID: 20 },
        sourceAvailable: 1e9, destinationNeeded: 1e9, sourceUnitPrice: 1,
        score: 1, jumps: 1, travelMinutes: 1,
        routeSpec: { allowedLogisticsClasses: ["feeder"], riskBand: "highsec", routeClass: "feeder" },
      }], { logisticsClass: "feeder", maximumCargoValueISK: 1e12, fittedProfile: fp });
      if (!candidate) continue;
      const actor = { actorID: "bay-carrier", role: "hauler", stockReservationID: "finite-fixture-fit" };
      const flight = { flightID: "bay-flight", family: "hauler", actorIDs: [actor.actorID], freightJobID: "bay-job" };
      const job = { jobID: flight.freightJobID, status: "in_transit", typeID, quantity: candidate.quantity,
        assignedFlightID: flight.flightID, cargoBays: candidate.cargoBays };
      require("../src/_secondary/capsuleerRecovery/freightCustody").freezeCargo(job, flight, { [actor.actorID]: actor }, 1);
      state.jobs[job.jobID] = job;
      const cargo = economy.getActorCargo(actor, flight);
      const result = npc.spawnNpcBatchInSystem(30000196, { runtimeKind: "nativeCombat", amount: 1,
        profileID: profiles.get(doctrine.doctrineID), transient: true, cargoOverride: cargo,
        skipInitialBehaviorTick: true, position: { x: 10000000, y: 0, z: 0 } });
      assert.equal(result.success, true, `${doctrine.doctrineID}: ${result.errorMsg}`);
      const entity = result.data.spawned[0].entity;
      const placed = store.listNativeCargoForEntity(entity.itemID).filter(row => row.cargoPurpose === "living_economy_manifest");
      assert.deepEqual(placed.map(row => [row.typeID, row.flagID, row.quantity]),
        cargo.map(row => [row.typeID, row.flagID, row.quantity]), doctrine.doctrineID);
      assert.equal(placed.reduce((sum, row) => sum + row.quantity, 0), candidate.quantity);
      rows.push({ doctrineID: doctrine.doctrineID, hull: fp.typeName, good: name,
        sized: candidate.quantity, placed: placed.map(row => ({ flagID: row.flagID, quantity: row.quantity })) });
      native.dematerializeNativeController(npc.getControllerByEntityID(entity.itemID), { persistState: false });
      store.removeNativeEntityCascade(entity.itemID);
    }
  }
  assert.ok(rows.length > 150);
  if (process.env.FREIGHT_NATIVE_BAY_REPORT) require("node:fs").writeFileSync(process.env.FREIGHT_NATIVE_BAY_REPORT, JSON.stringify(rows, null, 2));
});
