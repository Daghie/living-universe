"use strict";

// Combat escort crews: catalog packages, the combat contract role, and the
// follow_owner order. Mirrors industrialHirelingNavigation.test.js -- every
// service gets explicit in-memory dependencies, no default singletons.
// Must precede every product import: the catalog transitively reaches
// gameStore, which refuses to load in a node:test process that has not
// attested an isolated scratch store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  COMBAT_CONTRACT_KIND,
  CONTRACT_KIND,
  CREW_MEMBER_ROLE,
  listIndustrialMiningCrewPackages,
  resolveIndustrialMiningCrewPackage,
} = require(path.join(
  repoRoot,
  "server/src/services/industrialHirelings/industrialMiningCrewCatalog",
));
const {
  CONTRACT_STATE,
  ORDER,
  ROLE,
  createContractService,
  isCombatCrewContract,
  isMiningCrewContract,
} = require(path.join(
  repoRoot,
  "server/src/services/industrialHirelings/industrialHirelingContracts",
));
const {
  createIndustrialHirelingRuntime,
} = require(path.join(
  repoRoot,
  "server/src/services/industrialHirelings/industrialHirelingRuntime",
));

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createMemoryStateStore(initialContracts = []) {
  const contracts = new Map(
    initialContracts.map((contract) => [
      String(contract.contractID),
      cloneValue(contract),
    ]),
  );
  const archive = new Map();
  let serial = 0;
  return {
    allocateContractID(nowMs) {
      serial += 1;
      return {
        success: true,
        data: {
          contractID: `industrial-hireling-${String(serial).padStart(8, "0")}`,
          serial,
          allocatedAtMs: nowMs,
        },
      };
    },
    getContract(contractID) {
      return cloneValue(contracts.get(String(contractID)) || null);
    },
    getArchivedContract(contractID) {
      return cloneValue(archive.get(String(contractID)) || null);
    },
    listContracts(options = {}) {
      const ownerCharacterID = Math.trunc(Number(options.ownerCharacterID) || 0);
      const states = Array.isArray(options.states) ? new Set(options.states) : null;
      return [...contracts.values()]
        .filter((contract) => (
          !ownerCharacterID ||
          Number(contract.ownerCharacterID) === ownerCharacterID
        ))
        .filter((contract) => !states || states.has(String(contract.state || "")))
        .sort((left, right) => String(left.contractID).localeCompare(String(right.contractID)))
        .map(cloneValue);
    },
    saveContract(contract) {
      contracts.set(String(contract.contractID), cloneValue(contract));
      return { success: true, data: cloneValue(contract) };
    },
    archiveContract(contract, reason, nowMs) {
      contracts.delete(String(contract.contractID));
      archive.set(String(contract.contractID), {
        ...cloneValue(contract),
        archiveReason: reason,
        archivedAtMs: nowMs,
      });
      return { success: true, data: cloneValue(archive.get(String(contract.contractID))) };
    },
  };
}

function buildConfig(overrides = {}) {
  return {
    livingUniverseEnabled: true,
    industrialHirelingsEnabled: true,
    industrialHirelingsMiningEnabled: true,
    industrialHirelingsHaulingEnabled: true,
    industrialMiningCrewsEnabled: true,
    industrialHirelingsRemoteSitesEnabled: true,
    industrialHirelingsNavigationLegSeconds: 10,
    industrialHirelingsFollowNavigationLegSeconds: 3,
    industrialHirelingsMaxActivePerCharacter: 4,
    ...overrides,
  };
}

function createSiteCatalog() {
  return {
    validateSite() {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SITE_NOT_FOUND" };
    },
    describeSite() {
      return null;
    },
    describeSystem(systemID) {
      return {
        systemID: Number(systemID),
        systemName: `System ${Number(systemID)}`,
        security: 0.8,
        securityClass: "highsec",
      };
    },
  };
}

function createTopology() {
  return {
    getStationSolarSystemID(stationID) {
      return Number(stationID) === 100 ? 1 : 0;
    },
    getShortestPath(fromSystemID, toSystemID) {
      const source = Number(fromSystemID);
      const destination = Number(toSystemID);
      if (source === destination) return [source];
      // A flat two-jump universe is enough here; navigation itself is pinned
      // by industrialHirelingNavigation.test.js.
      return [source, destination];
    },
  };
}

function createService(store, configOverrides = {}) {
  return createContractService({
    config: buildConfig(configOverrides),
    stateStore: store,
    siteCatalog: createSiteCatalog(),
    navigationTopology: createTopology(),
  });
}

// currentSystemID is where the wing is docked. A wing hired in the system the
// test then deploys it in has no route to fly, which is what the deployment
// tests below are about; travelling to the order is pinned separately, in this
// file and in industrialHirelingNavigation.test.js.
function hireCombatWing(service, nowMs = 5_000, currentSystemID = 1) {
  const hired = service.hire({
    crewTypeID: "frigate_escort_wing",
    ownerCharacterID: 42,
    ownerCorporationID: 84,
    homeStationID: 100,
    currentSystemID,
  }, nowMs);
  assert.equal(hired.success, true, hired.errorMsg);
  return hired.data;
}

test("the catalog carries combat escort packages alongside the mining tiers", () => {
  const frigateWing = resolveIndustrialMiningCrewPackage("frigate_escort_wing");
  assert.ok(frigateWing, "frigate_escort_wing must resolve");
  assert.equal(frigateWing.contractKind, COMBAT_CONTRACT_KIND);
  assert.ok(frigateWing.memberSlots.length >= 3);
  assert.ok(frigateWing.memberSlots.every(
    (slot) => slot.role === CREW_MEMBER_ROLE.COMBAT,
  ), "every escort slot is a combat slot");
  assert.ok(frigateWing.memberSlots.some((slot) => slot.isCrewChief));
  assert.ok(frigateWing.pricing.mobilizationFeeISK > 0);
  assert.ok(frigateWing.pricing.activePayrollISKPerHour > 0);

  const cruiserWing = resolveIndustrialMiningCrewPackage("cruiser_escort_wing");
  assert.ok(cruiserWing, "cruiser_escort_wing must resolve");
  assert.equal(cruiserWing.contractKind, COMBAT_CONTRACT_KIND);
  assert.ok(
    cruiserWing.pricing.mobilizationFeeISK > frigateWing.pricing.mobilizationFeeISK,
    "the cruiser wing quotes above the frigate wing",
  );

  // The mining tiers are untouched.
  const barge = resolveIndustrialMiningCrewPackage("barge_crew");
  assert.equal(barge.contractKind, CONTRACT_KIND);
  const kinds = new Set(
    listIndustrialMiningCrewPackages().map((entry) => entry.contractKind),
  );
  assert.deepEqual([...kinds].sort(), [COMBAT_CONTRACT_KIND, CONTRACT_KIND].sort());
});

test("hiring a combat wing builds a combat crew contract", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service);

  assert.equal(contract.schemaVersion, 2);
  assert.equal(contract.contractKind, COMBAT_CONTRACT_KIND);
  assert.equal(contract.role, ROLE.COMBAT);
  assert.equal(contract.state, CONTRACT_STATE.ACTIVE);
  assert.equal(contract.order, ORDER.STANDBY);
  assert.ok(isCombatCrewContract(contract));
  assert.equal(isMiningCrewContract(contract), false);
  assert.ok(Array.isArray(contract.combatEntityIDs));
  assert.deepEqual(contract.combatEntityIDs, []);
  assert.ok(contract.members.length >= 3);
  for (const member of contract.members) {
    assert.equal(member.role, CREW_MEMBER_ROLE.COMBAT);
    assert.equal(member.state, "unmaterialized");
    assert.ok(member.shipIdentityID > 0);
  }
  // The quote is copied onto the record like every other crew's.
  assert.ok(contract.activePayrollISKPerHour > 0);
  assert.ok(contract.quotedDoctrine.threatDoctrine);
});

test("a combat hire is refused when crew mode is off", () => {
  const service = createService(
    createMemoryStateStore(),
    { industrialMiningCrewsEnabled: false },
  );
  const hired = service.hire({
    crewTypeID: "frigate_escort_wing",
    ownerCharacterID: 42,
    homeStationID: 100,
  }, 5_000);
  assert.equal(hired.success, false);
  assert.equal(hired.errorMsg, "INDUSTRIAL_MINING_CREWS_DISABLED");
});

test("a legacy individual hire cannot claim the combat role", () => {
  const service = createService(createMemoryStateStore());
  const hired = service.hire({
    role: "combat",
    ownerCharacterID: 42,
    homeStationID: 100,
  }, 5_000);
  assert.equal(hired.success, false);
  assert.equal(hired.errorMsg, "INDUSTRIAL_HIRELING_INVALID_HIRE_REQUEST");
});

test("follow_owner is accepted for a combat crew and records the owner's position", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service);

  const ordered = service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  assert.equal(ordered.success, true, ordered.errorMsg);
  assert.equal(ordered.data.order, ORDER.FOLLOW_OWNER);
  assert.equal(ordered.data.assignedSystemID, 7);
  assert.equal(ordered.data.assignedTargetID, 9_001);
  // The wing is docked in system 1 and the employer is in system 7, so the
  // order is a journey. It used to be a fact: navigation arrived at the
  // assignment the instant the order was given, and the hulls appeared.
  assert.equal(ordered.data.navigation.currentSystemID, 1);
  assert.equal(ordered.data.navigation.phase, "in_transit");
  assert.deepEqual(ordered.data.navigation.routeSystemIDs, [1, 7]);
});

test("a combat crew refuses mining and hauling orders", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service);

  for (const order of ["support_mining", "haul_operation"]) {
    const refused = service.issueOrder({
      ownerCharacterID: 42,
      contractID: contract.contractID,
      order,
      assignedSystemID: 7,
    }, 6_000);
    assert.equal(refused.success, false, `${order} must be refused`);
    assert.equal(refused.errorMsg, "INDUSTRIAL_HIRELING_ORDER_NOT_SUPPORTED_FOR_ROLE");
  }
});

test("a mining crew refuses follow_owner", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const hired = service.hire({
    crewTypeID: "venture_crew",
    ownerCharacterID: 42,
    homeStationID: 100,
    currentSystemID: 1,
  }, 5_000);
  assert.equal(hired.success, true, hired.errorMsg);

  const refused = service.issueOrder({
    ownerCharacterID: 42,
    contractID: hired.data.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "INDUSTRIAL_HIRELING_ORDER_NOT_SUPPORTED_FOR_ROLE");
});

test("return_home clears the follow assignment", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service);

  service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  const home = service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "return_home",
  }, 7_000);
  assert.equal(home.success, true, home.errorMsg);
  assert.equal(home.data.order, ORDER.RETURN_HOME);
  assert.equal(home.data.assignedSystemID, 0);
  assert.equal(home.data.assignedTargetID, 0);
});

test("the runtime binding buckets combat hulls into combatEntityIDs", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service);

  const bound = service.setCrewRuntimeBinding({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    runtimeFleetID: 501,
    memberBindings: contract.members.map((member, index) => ({
      slotID: member.slotID,
      runtimeEntityID: 7_000 + index,
      runtimeShipItemID: 8_000 + index,
      state: "materialized",
    })),
  }, 8_000);
  assert.equal(bound.success, true, bound.errorMsg);
  assert.deepEqual(
    bound.data.combatEntityIDs,
    contract.members.map((_member, index) => 7_000 + index),
  );
  assert.deepEqual(bound.data.minerEntityIDs, []);
  assert.deepEqual(bound.data.haulerEntityIDs, []);
  assert.deepEqual(
    [...bound.data.runtimeEntityIDs].sort((a, b) => a - b),
    bound.data.combatEntityIDs,
  );

  // Pausing stands the crew down and clears every runtime field, combat
  // bucket included.
  const paused = service.pause({
    ownerCharacterID: 42,
    contractID: contract.contractID,
  }, 9_000);
  assert.equal(paused.success, true, paused.errorMsg);
  assert.deepEqual(paused.data.combatEntityIDs, []);
  assert.equal(paused.data.order, ORDER.STANDBY);
  assert.ok(paused.data.members.every((member) => member.runtimeEntityID === 0));
});

// ---------------------------------------------------------------------------
// Runtime: materialization and the follow loop, against stub seams.
// ---------------------------------------------------------------------------

function buildOwnerSession(systemID = 7, shipID = 9_001) {
  return { characterID: 42, _space: { systemID, shipID } };
}

function buildFakeScene(systemID = 7, session = buildOwnerSession(systemID)) {
  const entities = new Map();
  const scene = {
    systemID,
    sessions: new Map([["session", session]]),
    getEntityByID(entityID) {
      const id = Number(entityID) || 0;
      if (!id) return null;
      if (!entities.has(id)) {
        entities.set(id, {
          itemID: id,
          typeID: 603,
          position: { x: 0, y: 0, z: 0 },
        });
      }
      return entities.get(id);
    },
    broadcastSlimItemChanges() {},
  };
  return scene;
}

function buildEscortRuntimeHarness(service, store) {
  const spawnCalls = [];
  const destroyCalls = [];
  const oreDeliveries = [];
  const scene = buildFakeScene();
  const session = scene.sessions.get("session");

  const runtime = createIndustrialHirelingRuntime({
    config: buildConfig(),
    contractService: service,
    miningOperations: {
      getManagedMiningFleet() {
        return null;
      },
      destroyManagedMiningFleetsByOwner(input) {
        destroyCalls.push(input);
        return { success: true, data: { destroyedCount: 0 } };
      },
      settleManagedMiningFleetCargo() {
        return { success: true, data: { transferredVolumeM3: 0 } };
      },
      spawnManagedIndustrialMiningCrew(spawnScene, options) {
        spawnCalls.push({ scene: spawnScene, options });
        const memberBindings = options.roster.map((member, index) => ({
          memberID: member.memberID,
          index,
          entityID: 7_000 + index,
          role: member.role,
          profileID: member.profileID,
        }));
        // Bucket by the roster's own roles: an escort wing is all combat
        // hulls, a mining crew is not, and the runtime validates that the
        // buckets it gets back match the roster it sent.
        const idsForRole = (role) => memberBindings
          .filter((binding) => binding.role === role)
          .map((binding) => binding.entityID);
        const entityIDs = memberBindings.map((binding) => binding.entityID);
        const combatEntityIDs = idsForRole("combat");
        return {
          success: true,
          data: {
            fleetRecord: {
              fleetID: 501,
              fleetKind: options.fleetKind || "mining",
              managedRoster: memberBindings,
              combatEntityIDs,
            },
            entityIDs,
            minerEntityIDs: idsForRole("miner"),
            supportEntityIDs: idsForRole("mining_support"),
            haulerEntityIDs: idsForRole("hauler"),
            combatEntityIDs,
            memberBindings,
          },
        };
      },
    },
    spaceRuntime: {
      scenes: new Map([[7, scene]]),
      ensureScene(systemID) {
        return Number(systemID) === 7 ? scene : null;
      },
    },
    cargoCustody: {
      getOpenManifestForContract() {
        return null;
      },
    },
    droneRuntime: {
      exportManagedNpcDroneStock() {
        return { success: true, data: null };
      },
      importManagedNpcDroneStock() {
        return { success: true };
      },
    },
    physicalBudget: {
      reserve() {
        return { success: true };
      },
      getReservation() {
        return null;
      },
      release() {
        return true;
      },
    },
    identityService: {
      markCrewInSpace(contract) {
        return {
          success: true,
          data: {
            contract: cloneValue(contract),
            memberIdentities: (contract.members || []).map((member, index) => ({
              member: cloneValue(member),
              pilot: {
                characterID: 91_000_000 + index,
                characterName: `Escort Pilot ${index + 1}`,
                corporationID: 98_000_001,
              },
              actorID: `escort-actor-${index + 1}`,
            })),
          },
        };
      },
      markCrewDocked() {
        return { success: true };
      },
      markDocked() {
        return { success: true };
      },
    },
    sessionRegistry: {
      findSessionByCharacterID(characterID) {
        return Number(characterID) === 42 ? session : null;
      },
    },
    oreHandover: {
      handleDelivery(input) {
        oreDeliveries.push(input);
        return { success: true };
      },
      reconcile() {
        return { success: true, data: { inspected: 0 } };
      },
    },
  });
  return { runtime, scene, session, spawnCalls, destroyCalls, oreDeliveries, store };
}

test("applyOrder materializes a combat wing as an escort fleet on the owner's grid", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service, 5_000, 7);
  const ordered = service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  assert.equal(ordered.success, true, ordered.errorMsg);

  const harness = buildEscortRuntimeHarness(service, store);
  const applied = harness.runtime.applyOrder(harness.session, ordered.data, { nowMs: 7_000 });
  assert.equal(applied.success, true, applied.errorMsg);
  assert.equal(harness.spawnCalls.length, 1);

  const spawnOptions = harness.spawnCalls[0].options;
  assert.equal(spawnOptions.fleetKind, "escort");
  assert.equal(spawnOptions.targetShipID, 9_001, "the wing anchors on the owner's ship");
  assert.ok(spawnOptions.roster.every((member) => member.role === "combat"));
  assert.equal(spawnOptions.onOreDelivered, undefined, "a combat wing carries no ore");
  assert.equal(spawnOptions.oreCompression, undefined, "and compresses none");

  const persisted = store.getContract(contract.contractID);
  assert.equal(persisted.runtimeFleetID, 501);
  assert.deepEqual(persisted.combatEntityIDs, [7_000, 7_001, 7_002]);
  assert.ok(persisted.members.every((member) => member.state === "in_space"));
});

test("a combat wing ordered to standby stands down instead of spawning", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service);

  const harness = buildEscortRuntimeHarness(service, store);
  const applied = harness.runtime.applyOrder(harness.session, contract, { nowMs: 7_000 });
  assert.equal(applied.success, true, applied.errorMsg);
  assert.equal(harness.spawnCalls.length, 0, "standby must not spawn");
  assert.ok(harness.destroyCalls.length >= 1, "standby stands the wing down");
});

test("reconcileFollowAssignments re-plans the route when the owner changes system", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service, 5_000, 7);
  const ordered = service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  assert.equal(ordered.success, true, ordered.errorMsg);

  const harness = buildEscortRuntimeHarness(service, store);
  // The owner has jumped: their session now reads system 3.
  harness.session._space.systemID = 3;

  const reconciled = harness.runtime.reconcileFollowAssignments({ nowMs: 8_000 });
  assert.equal(reconciled.success, true, reconciled.errorMsg);
  assert.equal(reconciled.data.replannedCount, 1);

  const persisted = store.getContract(contract.contractID);
  assert.equal(persisted.assignedSystemID, 3, "the assignment follows the owner");
  assert.equal(persisted.order, ORDER.FOLLOW_OWNER);
  assert.equal(persisted.navigation.phase, "in_transit", "the wing travels virtually");
  assert.deepEqual(persisted.navigation.routeSystemIDs, [7, 3]);
});

test("a wing chasing its employer crosses gates faster than a crew making a delivery", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service);
  service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);

  const harness = buildEscortRuntimeHarness(service, store);
  harness.session._space.systemID = 3;
  harness.runtime.reconcileFollowAssignments({ nowMs: 8_000 });

  const persisted = store.getContract(contract.contractID);
  assert.equal(
    persisted.navigation.legDurationMs, 3_000,
    "every leg a wing spends in transit is a leg its employer flies alone",
  );

  // The short leg belongs to chasing an employer, not to the wing. A route it
  // is sent on by hand still travels at the ordinary crew speed.
  const sent = service.setDestination({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    destinationStationID: 100,
  }, 9_000);
  assert.equal(sent.success, true, sent.errorMsg);
  assert.equal(sent.data.navigation.legDurationMs, 10_000);
});

test("reconcileArrivedCrewPresence stands up a wing that arrived after its employer", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service, 5_000, 7);
  const ordered = service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  assert.equal(ordered.success, true, ordered.errorMsg);
  assert.equal(ordered.data.runtimeFleetID, 0, "the wing is virtual until something deploys it");

  // Nothing has observed a scene here: the employer never left system 7, so
  // the scene-observed hook cannot fire, and this pass is the only thing that
  // turns the arrival into hulls.
  const harness = buildEscortRuntimeHarness(service, store);
  const reconciled = harness.runtime.reconcileArrivedCrewPresence({ nowMs: 9_000 });
  assert.equal(reconciled.success, true, reconciled.errorMsg);
  assert.equal(reconciled.data.materializedCount, 1);
  assert.equal(harness.spawnCalls.length, 1);
  assert.equal(harness.spawnCalls[0].options.fleetKind, "escort");

  const persisted = store.getContract(contract.contractID);
  assert.equal(persisted.runtimeFleetID, 501);
  assert.deepEqual(persisted.combatEntityIDs, [7_000, 7_001, 7_002]);
});

test("reconcileArrivedCrewPresence waits for the employer to reach the assignment", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service, 5_000, 7);
  service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);

  const harness = buildEscortRuntimeHarness(service, store);
  // The owner has already jumped on again. Deploying onto the grid they just
  // left would spawn a wing into an empty system for the reconciler above to
  // immediately despawn.
  harness.session._space.systemID = 3;
  const reconciled = harness.runtime.reconcileArrivedCrewPresence({ nowMs: 9_000 });
  assert.equal(reconciled.success, true, reconciled.errorMsg);
  assert.equal(reconciled.data.materializedCount, 0);
  assert.equal(reconciled.data.deferredCount, 1);
  assert.equal(harness.spawnCalls.length, 0);
});

test("reconcileArrivedCrewPresence will not rebuild a wing that lost hulls", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service, 5_000, 7);
  const ordered = service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  assert.equal(ordered.success, true, ordered.errorMsg);

  // The wing died. Its members keep `state: "lost"` through the binding
  // clear, and the roster is authored from the catalog -- so redeploying on a
  // timer would hand back every hull it just lost.
  const wiped = store.getContract(contract.contractID);
  wiped.members = wiped.members.map((member) => ({ ...member, state: "lost" }));
  store.saveContract(wiped);

  const harness = buildEscortRuntimeHarness(service, store);
  const reconciled = harness.runtime.reconcileArrivedCrewPresence({ nowMs: 9_000 });
  assert.equal(reconciled.success, true, reconciled.errorMsg);
  assert.equal(reconciled.data.materializedCount, 0);
  assert.equal(reconciled.data.lostCount, 1);
  assert.equal(harness.spawnCalls.length, 0, "replacing losses is the owner's call");
});

test("reconcileArrivedCrewPresence ignores a wing that is not following", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  hireCombatWing(service);

  const harness = buildEscortRuntimeHarness(service, store);
  const reconciled = harness.runtime.reconcileArrivedCrewPresence({ nowMs: 9_000 });
  assert.equal(reconciled.success, true, reconciled.errorMsg);
  assert.equal(reconciled.data.inspectedCount, 0, "a wing on standby stays docked");
  assert.equal(harness.spawnCalls.length, 0);
});

test("reconcileArrivedCrewPresence stands up a mining crew that travelled to its order", () => {
  // Mining crews travel to their orders now, so they arrive the same way a
  // wing does: virtual, in a system whose scene was never re-observed. Without
  // this pass the crew would sit in Local and never become hulls.
  const store = createMemoryStateStore();
  const service = createService(store);
  const hired = service.hire({
    crewTypeID: "venture_crew",
    ownerCharacterID: 42,
    ownerCorporationID: 84,
    homeStationID: 100,
    currentSystemID: 7,
  }, 5_000);
  assert.equal(hired.success, true, hired.errorMsg);
  const ordered = service.issueOrder({
    ownerCharacterID: 42,
    contractID: hired.data.contractID,
    order: ORDER.SUPPORT_MINING,
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  assert.equal(ordered.success, true, ordered.errorMsg);
  assert.equal(ordered.data.runtimeFleetID, 0, "the crew is virtual until something deploys it");

  const harness = buildEscortRuntimeHarness(service, store);
  const reconciled = harness.runtime.reconcileArrivedCrewPresence({ nowMs: 9_000 });
  assert.equal(reconciled.success, true, reconciled.errorMsg);
  assert.equal(reconciled.data.materializedCount, 1);
  assert.equal(harness.spawnCalls.length, 1);
  assert.equal(harness.spawnCalls[0].options.fleetKind, "mining");
  assert.deepEqual(
    harness.spawnCalls[0].options.departureStationIDs, [100, 100],
    "the crew undocks from the station holding its contract",
  );

  // Its delivered ore goes to the employer at the hire station, not to economy stock.
  const sink = harness.spawnCalls[0].options.onOreDelivered;
  assert.equal(typeof sink, "function");
  const delivery = { manifestID: "m-1", lines: [{ typeID: 1230, units: 10 }], deliveredAtMs: 9_500 };
  assert.equal(sink(delivery).success, true);
  assert.equal(harness.oreDeliveries.length, 1);
  assert.equal(harness.oreDeliveries[0].delivery, delivery);
  assert.equal(harness.oreDeliveries[0].hireContract.ownerCharacterID, 42);
  assert.equal(harness.oreDeliveries[0].hireContract.homeStationID, 100);
  assert.equal(harness.oreDeliveries[0].nowMs, 9_500);
});

test("reconcileFollowAssignments leaves a wing alone when the owner has not moved", () => {
  const store = createMemoryStateStore();
  const service = createService(store);
  const contract = hireCombatWing(service);
  const ordered = service.issueOrder({
    ownerCharacterID: 42,
    contractID: contract.contractID,
    order: "follow_owner",
    assignedSystemID: 7,
    assignedTargetID: 9_001,
  }, 6_000);
  assert.equal(ordered.success, true, ordered.errorMsg);
  const revisionBefore = store.getContract(contract.contractID).revision;

  const harness = buildEscortRuntimeHarness(service, store);
  const reconciled = harness.runtime.reconcileFollowAssignments({ nowMs: 8_000 });
  assert.equal(reconciled.success, true, reconciled.errorMsg);
  assert.equal(reconciled.data.replannedCount, 0);
  assert.equal(store.getContract(contract.contractID).revision, revisionBefore);
});
