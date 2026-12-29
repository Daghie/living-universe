"use strict";

// Living Universe: transient NPC drones (escort wings, managed crew-defence
// flights and their stock ledger) and NPC mining drones. Beside stock
// droneRuntime, which hands in its own helpers.

function createLuNpcDroneFlights(deps) {
  const {
    getMineableState,
    resolveDroneMiningSnapshot,
    isDroneMiningCompatibleWithTarget,
    DRONE_COMMAND_MINE,
    captureDroneClientState,
    STATE_APPROACHING,
    syncDronePursuitBehavior,
    MIN_ORBIT_DISTANCE_METERS,
    persistAndNotifyDroneState,
    resolveItemByTypeID,
    toInt,
    DRONE_CATEGORY_ID,
    buildDroneLaunchSpaceState,
    getRuntime,
    toNumber,
    hydrateDroneEntityFromItem,
    copyControllerIdentity,
    assignDroneCombatTask,
    prepareLivingDroneOpening,
    log,
    clearRecalledDroneEntityState,
    markSceneControlledCombatDroneIndexDirty,
    hasDamageableHealth,
    STATE_IDLE,
    lazyRequire,
  } = deps;

  // One transient NPC drone, spawned and put on a target. Both NPC drone paths go through here:
  // the escort wing above and the managed crew-defence flights below, which differ only in
  // whether the drone is drawn from a ledger. Keeping the spawn in one function is what stops
  // the two drifting into two subtly different kinds of NPC drone.
  function assignNpcDroneMiningTask(scene, drone, controller, target, options = {}) {
    const state = getMineableState(scene, target?.itemID);
    const snapshot = resolveDroneMiningSnapshot(drone, controller);
    if (!state || state.remainingQuantity <= 0 || !snapshot || !isDroneMiningCompatibleWithTarget(drone, state)) {
      return { success: false, errorMsg: "NPC_DRONE_MINING_TARGET_INVALID" };
    }
    if (drone.droneCommand === DRONE_COMMAND_MINE && drone.droneMining?.targetID === target.itemID) return { success: true };
    const before = captureDroneClientState(drone);
    drone.targetID = target.itemID;
    drone.droneCommand = DRONE_COMMAND_MINE;
    drone.droneCombat = null;
    drone.droneMining = { targetID: target.itemID, cycleStartedAtMs: null, nextCycleAtMs: null, fxCycleKey: null, snapshot };
    drone.activityState = STATE_APPROACHING;
    syncDronePursuitBehavior(scene, drone, target, Math.max(MIN_ORBIT_DISTANCE_METERS, snapshot.orbitDistanceMeters || 0));
    persistAndNotifyDroneState(drone, before);
    return { success: true };
  }

  function spawnTransientNpcDroneEntity(
    scene,
    controllerEntity,
    targetEntity,
    typeID,
    launchIndex,
    options = {},
  ) {
    const typeRecord = resolveItemByTypeID(typeID);
    if (
      !typeRecord ||
      toInt(typeRecord.categoryID, 0) !== DRONE_CATEGORY_ID
    ) {
      return { success: false, errorMsg: `INVALID_DRONE_TYPE:${typeID}` };
    }

    const spaceState = buildDroneLaunchSpaceState(controllerEntity, launchIndex);
    const spawnResult = getRuntime().spawnDynamicShip(
      scene.systemID,
      {
        itemID: 0,
        typeID,
        groupID: toInt(typeRecord.groupID, 0),
        categoryID: DRONE_CATEGORY_ID,
        itemName: String(typeRecord.name || "Escort Drone"),
        ownerID: toInt(controllerEntity.ownerID, 0),
        characterID: 0,
        pilotCharacterID: toInt(
          controllerEntity.npcPilotCharacterID ??
            controllerEntity.pilotCharacterID,
          0,
        ),
        corporationID: toInt(controllerEntity.corporationID, 0),
        allianceID: toInt(controllerEntity.allianceID, 0),
        warFactionID: toInt(controllerEntity.warFactionID, 0),
        radius: Math.max(1, toNumber(typeRecord.radius, 15)),
        spaceState,
        conditionState: {
          shieldCharge: 1,
          armorDamage: 0,
          damage: 0,
          charge: 1,
        },
        skillMap:
          controllerEntity.skillMap instanceof Map
            ? controllerEntity.skillMap
            : undefined,
      },
      {
        broadcast: false,
        persistSpaceState: false,
      },
    );
    const droneEntity =
      spawnResult && spawnResult.success && spawnResult.data
        ? spawnResult.data.entity
        : null;
    if (!droneEntity) {
      return {
        success: false,
        errorMsg:
          (spawnResult && spawnResult.errorMsg) || `DRONE_SPAWN_FAILED:${typeID}`,
      };
    }

    droneEntity.kind = "drone";
    droneEntity.categoryID = DRONE_CATEGORY_ID;
    hydrateDroneEntityFromItem(droneEntity, {
      itemID: droneEntity.itemID,
      typeID,
      groupID: toInt(typeRecord.groupID, 0),
      categoryID: DRONE_CATEGORY_ID,
      itemName: String(typeRecord.name || "Escort Drone"),
      ownerID: toInt(controllerEntity.ownerID, 0),
      launcherID: toInt(controllerEntity.itemID, 0),
      customInfo: String(options.customInfo || "transientNpcEscortDrone"),
    });
    droneEntity.transientNpcDrone = true;
    droneEntity.persistSpaceState = false;
    droneEntity.launcherID = toInt(controllerEntity.itemID, 0);
    droneEntity.controllerID = toInt(controllerEntity.itemID, 0);
    copyControllerIdentity(droneEntity, controllerEntity);
    droneEntity.droneStateVisible = true;
    if (scene.droneEntityIDs instanceof Set) {
      scene.droneEntityIDs.add(droneEntity.itemID);
    }
    scene.broadcastAddBalls([droneEntity], null, {
      freshAcquire: true,
      minimumLeadFromCurrentHistory: 2,
    });

    const assignment = (options.task === "mining" ? assignNpcDroneMiningTask : assignDroneCombatTask)(
      scene,
      droneEntity,
      controllerEntity,
      targetEntity,
      {
        nowMs: options.nowMs,
        autoAssigned: true,
      },
    );
    if (!assignment.success) {
      scene.removeDynamicEntity(droneEntity.itemID, {
        broadcast: true,
        persistSpaceState: false,
      });
      return {
        success: false,
        errorMsg: assignment.errorMsg || `DRONE_ASSIGNMENT_FAILED:${typeID}`,
      };
    }
    return { success: true, droneEntity };
  }

  function spawnTransientNpcDroneWing(
    scene,
    controllerEntity,
    targetEntity,
    entries = [],
    options = {},
  ) {
    if (!scene || !controllerEntity || !targetEntity) {
      return {
        success: false,
        errorMsg: "NPC_DRONE_INVALID_CONTEXT",
        droneEntityIDs: [],
      };
    }

    // Narrow LU boundary, including the existing mining/follow-defense issuer.
    // Stub/stock/player/hired non-LU spawns pass through unchanged. Refusal comes
    // before any child entity, inventory, reservation or reconciliation work.
    if (Array.isArray(entries) && entries.some(entry => Number(entry.quantity) > 0 && Number(entry.typeID) > 0)) {
      const now = scene.getCurrentSimTimeMs ? scene.getCurrentSimTimeMs() : options.nowMs;
      const opening = prepareLivingDroneOpening(scene, controllerEntity, targetEntity, now);
      if (!opening.ready) return { success: false, errorMsg: "LU_DRONE_OPENING_PENDING", droneEntityIDs: [] };
    }

    const authored = (Array.isArray(entries) ? entries : [])
      .flatMap((entry) =>
        Array.from(
          {
            length: Math.max(
              0,
              Math.min(5, toInt(entry && entry.quantity, 0)),
            ),
          },
          () => toInt(entry && entry.typeID, 0),
        ),
      )
      .filter((typeID) => typeID > 0)
      .slice(0, 5);
    const spawnedIDs = [];
    const errors = [];

    for (let index = 0; index < authored.length; index += 1) {
      const spawned = spawnTransientNpcDroneEntity(
        scene,
        controllerEntity,
        targetEntity,
        authored[index],
        index,
        { nowMs: options.nowMs },
      );
      if (!spawned.success) {
        errors.push(spawned.errorMsg);
        continue;
      }
      spawnedIDs.push(spawned.droneEntity.itemID);
    }

    return {
      success: spawnedIDs.length > 0 || authored.length === 0,
      droneEntityIDs: spawnedIDs,
      ...(errors.length > 0
        ? {
            errorMsg: errors.join(","),
            errors,
          }
        : {}),
    };
  }

  // -- Managed NPC drone flights and their stock ledger -------------------------------------
  //
  // Living Universe's second NPC drone lane. The escort wing above spawns a flight from authored
  // doctrine and throws it away; a hired industrial crew's drones are the employer's property, so
  // they are counted. A unit that dies is gone until the contract is re-crewed, and a crew that
  // goes off-grid and comes back brings its bay with it.
  //
  // The ledger's shape is not invented here. `setManagedDroneStock`
  // (services/industrialHirelings/industrialHirelingContracts.js) persists it, `recordHullLoss`
  // writes every unit to "lost" when the hull dies, and verifyIndustrialHirelingContracts.js
  // exercises the whole materialise/lose/stand-down/restart cycle against a fake of these
  // functions. That fake is the specification these three match.
  //
  // The ledger lives in memory, keyed by controller entity ID. Durability is the contract's job:
  // the hireling runtime exports before a crew dematerialises and imports when it comes back.

  const MANAGED_NPC_DRONE_STOCK_SCHEMA_VERSION = 1;
  const MANAGED_NPC_DRONE_UNIT_AVAILABLE = "available";
  const MANAGED_NPC_DRONE_UNIT_DEPLOYED = "deployed";
  const MANAGED_NPC_DRONE_UNIT_LOST = "lost";
  const managedNpcDroneLedgersByControllerID = new Map();
  const managedNpcDroneFlightsByFlightID = new Map();
  let managedNpcDroneFlightSequence = 0;

  function resolveManagedControllerID(controllerEntityOrID) {
    if (controllerEntityOrID && typeof controllerEntityOrID === "object") {
      return toInt(controllerEntityOrID.itemID, 0);
    }
    return toInt(controllerEntityOrID, 0);
  }

  function resolveManagedDroneBayEntries(controllerEntity, overrideEntries = null) {
    const candidates = [
      overrideEntries,
      controllerEntity && controllerEntity.governedDroneBay,
      controllerEntity && controllerEntity.droneBay,
      controllerEntity && controllerEntity.npcDroneBay,
    ];
    const entries =
      candidates.find((entry) => Array.isArray(entry) && entry.length > 0) || [];
    return entries
      .map((entry) => ({
        typeID: toInt(entry && (entry.typeID ?? entry.droneTypeID), 0),
        quantity: Math.max(0, toInt(entry && (entry.quantity ?? entry.launchCount), 0)),
      }))
      .filter((entry) => entry.typeID > 0 && entry.quantity > 0);
  }

  function buildManagedDefinitionSignature(units) {
    return units
      .map((unit) => `${unit.unitID}=${unit.typeID}`)
      .join("|");
  }

  function recountManagedDroneStock(ledger) {
    const counts = { available: 0, deployed: 0, lost: 0 };
    for (const unit of ledger.units) {
      if (Object.prototype.hasOwnProperty.call(counts, unit.status)) {
        counts[unit.status] += 1;
      }
    }
    ledger.countByStatus = counts;
    return ledger;
  }

  function buildManagedDroneStockSnapshot(ledger) {
    return {
      schemaVersion: ledger.schemaVersion,
      stockID: ledger.stockID,
      systemID: ledger.systemID,
      controllerID: ledger.controllerID,
      controllerTypeID: ledger.controllerTypeID,
      definitionSignature: ledger.definitionSignature,
      createdAtMs: ledger.createdAtMs,
      updatedAtMs: ledger.updatedAtMs,
      countByStatus: { ...ledger.countByStatus },
      units: ledger.units.map((unit) => ({ ...unit })),
    };
  }

  function normalizeManagedDroneUnit(rawUnit, unitIndex) {
    const typeID = toInt(rawUnit && (rawUnit.typeID ?? rawUnit.droneTypeID), 0);
    const status = [
      MANAGED_NPC_DRONE_UNIT_AVAILABLE,
      MANAGED_NPC_DRONE_UNIT_DEPLOYED,
      MANAGED_NPC_DRONE_UNIT_LOST,
    ].includes(String(rawUnit && rawUnit.status || ""))
      ? String(rawUnit.status)
      : MANAGED_NPC_DRONE_UNIT_AVAILABLE;
    return {
      unitIndex,
      unitID: String(
        rawUnit && rawUnit.unitID || `${typeID}:${unitIndex + 1}`,
      ),
      typeID,
      status,
      deployedFlightID: String(rawUnit && rawUnit.deployedFlightID || ""),
      deployedAtMs: Math.max(0, toInt(rawUnit && rawUnit.deployedAtMs, 0)),
      lostAtMs: Math.max(0, toInt(rawUnit && rawUnit.lostAtMs, 0)),
      lossReason: String(rawUnit && rawUnit.lossReason || ""),
    };
  }

  function createManagedDroneLedger(controllerEntity, bayEntries, options = {}) {
    const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
    const units = [];
    for (const entry of bayEntries) {
      for (let copy = 0; copy < entry.quantity; copy += 1) {
        units.push(normalizeManagedDroneUnit(
          {
            typeID: entry.typeID,
            unitID: `${entry.typeID}:${units.length + 1}`,
            status: MANAGED_NPC_DRONE_UNIT_AVAILABLE,
          },
          units.length,
        ));
      }
    }
    const ledger = {
      schemaVersion: MANAGED_NPC_DRONE_STOCK_SCHEMA_VERSION,
      stockID: String(
        options.stockID || `npc-drone-stock:${resolveManagedControllerID(controllerEntity)}`,
      ),
      systemID: toInt(options.systemID, 0),
      controllerID: resolveManagedControllerID(controllerEntity),
      controllerTypeID: toInt(controllerEntity && controllerEntity.typeID, 0),
      definitionSignature: buildManagedDefinitionSignature(units),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      countByStatus: { available: 0, deployed: 0, lost: 0 },
      units,
    };
    return recountManagedDroneStock(ledger);
  }

  function getManagedDroneLedger(controllerEntityOrID) {
    const controllerID = resolveManagedControllerID(controllerEntityOrID);
    return controllerID > 0
      ? managedNpcDroneLedgersByControllerID.get(controllerID) || null
      : null;
  }

  function touchManagedDroneLedger(ledger, nowMs) {
    ledger.updatedAtMs = Math.max(0, toInt(nowMs, Date.now()));
    return recountManagedDroneStock(ledger);
  }

  function listManagedFlightsForController(controllerEntityOrID) {
    const controllerID = resolveManagedControllerID(controllerEntityOrID);
    if (controllerID <= 0) {
      return [];
    }
    return [...managedNpcDroneFlightsByFlightID.values()]
      .filter((flight) => flight.controllerID === controllerID);
  }

  function notifyManagedFlightStock(flight, ledger, event = {}) {
    if (!flight || typeof flight.onStockChanged !== "function" || !ledger) {
      return;
    }
    try {
      flight.onStockChanged({
        ...event,
        flightID: flight.flightID,
        stock: buildManagedDroneStockSnapshot(ledger),
      });
    } catch (error) {
      log.error(
        `[NpcDrones] managed stock callback failed flight=${flight.flightID}: ` +
        String(error && error.message || error),
      );
    }
  }

  // A drone that is no longer on the grid was destroyed: transient NPC drones are never scooped
  // and never persist, so absence is the only loss signal there is. handleDroneDestroyed is not
  // usable for this -- it returns early when no player session is watching, which for an NPC
  // crew's drones is always.
  function reapLostManagedDrones(scene, flight, ledger, nowMs) {
    const survivors = [];
    let lostCount = 0;
    for (const droneEntityID of flight.droneEntityIDs) {
      const droneEntity = scene && typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(droneEntityID)
        : null;
      if (droneEntity) {
        survivors.push(droneEntityID);
        continue;
      }
      const unitID = flight.unitIDsByDroneEntityID.get(droneEntityID) || "";
      const unit = ledger
        ? ledger.units.find((candidate) => candidate.unitID === unitID)
        : null;
      if (unit && unit.status !== MANAGED_NPC_DRONE_UNIT_LOST) {
        unit.status = MANAGED_NPC_DRONE_UNIT_LOST;
        unit.deployedFlightID = "";
        unit.deployedAtMs = 0;
        unit.lostAtMs = Math.max(0, toInt(nowMs, Date.now()));
        unit.lossReason = "destroyed";
        lostCount += 1;
      }
      flight.unitIDsByDroneEntityID.delete(droneEntityID);
    }
    flight.droneEntityIDs = survivors;
    if (lostCount > 0) {
      if (ledger) {
        touchManagedDroneLedger(ledger, nowMs);
      }
      if (typeof flight.onDroneLost === "function") {
        try {
          flight.onDroneLost({ flightID: flight.flightID, lostCount });
        } catch (error) {
          log.error(
            `[NpcDrones] managed loss callback failed flight=${flight.flightID}: ` +
            String(error && error.message || error),
          );
        }
      }
      notifyManagedFlightStock(flight, ledger, {
        eventKind: "stock_transition",
        outcome: "lost",
        lostCount,
        atMs: nowMs,
      });
    }
    return lostCount;
  }

  // Ends a flight: every drone still in space comes off the grid and its unit goes back in the
  // bay. Units already reaped as lost stay lost -- a recall does not resurrect a dead drone.
  function closeManagedDroneFlight(scene, flight, options = {}) {
    const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
    const ledger = managedNpcDroneLedgersByControllerID.get(flight.controllerID) || null;
    const broadcast = options.broadcast !== false;
    let recalledCount = 0;
    if (options.reapLosses !== false) {
      reapLostManagedDrones(scene, flight, ledger, nowMs);
    }
    for (const droneEntityID of flight.droneEntityIDs) {
      const droneEntity = scene && typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(droneEntityID)
        : null;
      if (droneEntity && typeof scene.removeDynamicEntity === "function") {
        clearRecalledDroneEntityState(droneEntity);
        scene.removeDynamicEntity(droneEntityID, {
          broadcast,
          persistSpaceState: false,
        });
        recalledCount += 1;
      }
      const unitID = flight.unitIDsByDroneEntityID.get(droneEntityID) || "";
      const unit = ledger
        ? ledger.units.find((candidate) => candidate.unitID === unitID)
        : null;
      if (unit && unit.status === MANAGED_NPC_DRONE_UNIT_DEPLOYED) {
        unit.status = MANAGED_NPC_DRONE_UNIT_AVAILABLE;
        unit.deployedFlightID = "";
        unit.deployedAtMs = 0;
      }
    }
    flight.droneEntityIDs = [];
    flight.unitIDsByDroneEntityID.clear();
    managedNpcDroneFlightsByFlightID.delete(flight.flightID);
    if (ledger) {
      touchManagedDroneLedger(ledger, nowMs);
    }
    if (scene) {
      markSceneControlledCombatDroneIndexDirty(scene);
    }
    notifyManagedFlightStock(flight, ledger, {
      eventKind: "flight_closed",
      outcome: String(options.outcome || "recalled"),
      reason: String(options.reason || ""),
      recalledCount,
      atMs: nowMs,
    });
    if (typeof flight.onFlightClosed === "function") {
      try {
        flight.onFlightClosed({
          flightID: flight.flightID,
          reason: String(options.reason || ""),
          recalledCount,
        });
      } catch (error) {
        log.error(
          `[NpcDrones] managed close callback failed flight=${flight.flightID}: ` +
          String(error && error.message || error),
        );
      }
    }
    return { recalledCount, stock: ledger ? buildManagedDroneStockSnapshot(ledger) : null };
  }

  function launchManagedTransientNpcDroneFlight(
    scene,
    controllerEntity,
    selectedFlight,
    options = {},
  ) {
    const controllerID = resolveManagedControllerID(controllerEntity);
    if (!scene || !controllerEntity || controllerID <= 0) {
      return { success: false, errorMsg: "NPC_DRONE_INVALID_CONTEXT" };
    }
    const targetEntity = options.targetEntity || null;
    if (!targetEntity || (options.task !== "mining" && !hasDamageableHealth(targetEntity))) {
      return { success: false, errorMsg: "NPC_DRONE_LAUNCH_TARGET_INVALID" };
    }
    const droneTypeID = toInt(
      selectedFlight && (selectedFlight.droneTypeID ?? selectedFlight.typeID),
      0,
    );
    const launchCount = Math.max(
      0,
      toInt(selectedFlight && (selectedFlight.launchCount ?? selectedFlight.quantity), 0),
    );
    if (droneTypeID <= 0 || launchCount <= 0) {
      return { success: false, errorMsg: "NPC_DRONE_FLIGHT_NOT_AUTHORED" };
    }
    const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));

    let ledger = managedNpcDroneLedgersByControllerID.get(controllerID) || null;
    if (!ledger) {
      const bayEntries = resolveManagedDroneBayEntries(
        controllerEntity,
        options.bayEntries,
      );
      if (bayEntries.length <= 0) {
        return { success: false, errorMsg: "NPC_DRONE_STOCK_NOT_FOUND" };
      }
      ledger = createManagedDroneLedger(controllerEntity, bayEntries, {
        nowMs,
        systemID: scene.systemID,
        stockID: options.stockID,
      });
      managedNpcDroneLedgersByControllerID.set(controllerID, ledger);
    }
    ledger.systemID = toInt(scene.systemID, ledger.systemID);

    const available = ledger.units.filter((unit) =>
      unit.status === MANAGED_NPC_DRONE_UNIT_AVAILABLE &&
      unit.typeID === droneTypeID,
    ).slice(0, launchCount);
    if (available.length <= 0) {
      return { success: false, errorMsg: "NPC_DRONE_STOCK_EXHAUSTED" };
    }

    managedNpcDroneFlightSequence += 1;
    const flight = {
      flightID: `npc-drone-flight:${controllerID}:${managedNpcDroneFlightSequence}`,
      controllerID,
      ownerKind: String(options.ownerKind || ""),
      ownerID: options.ownerID ?? null,
      provenance: options.provenance || null,
      droneEntityIDs: [],
      unitIDsByDroneEntityID: new Map(),
      targetEntityID: toInt(targetEntity.itemID, 0),
      launchedAtMs: nowMs,
      onStockChanged: typeof options.onStockChanged === "function"
        ? options.onStockChanged
        : null,
      onDroneLost: typeof options.onDroneLost === "function"
        ? options.onDroneLost
        : null,
      onFlightClosed: typeof options.onFlightClosed === "function"
        ? options.onFlightClosed
        : null,
    };

    const errors = [];
    for (const [index, unit] of available.entries()) {
      const spawned = spawnTransientNpcDroneEntity(
        scene,
        controllerEntity,
        targetEntity,
        droneTypeID,
        index,
        { nowMs, customInfo: "managedNpcDrone", task: options.task },
      );
      if (!spawned.success) {
        errors.push(spawned.errorMsg);
        continue;
      }
      const droneEntityID = toInt(spawned.droneEntity.itemID, 0);
      spawned.droneEntity.managedNpcDroneFlightID = flight.flightID;
      flight.droneEntityIDs.push(droneEntityID);
      flight.unitIDsByDroneEntityID.set(droneEntityID, unit.unitID);
      unit.status = MANAGED_NPC_DRONE_UNIT_DEPLOYED;
      unit.deployedFlightID = flight.flightID;
      unit.deployedAtMs = nowMs;
    }

    if (flight.droneEntityIDs.length <= 0) {
      return {
        success: false,
        errorMsg: errors.length > 0
          ? errors.join(",")
          : "NPC_DRONE_LAUNCH_FAILED",
      };
    }

    managedNpcDroneFlightsByFlightID.set(flight.flightID, flight);
    touchManagedDroneLedger(ledger, nowMs);
    markSceneControlledCombatDroneIndexDirty(scene);
    return {
      success: true,
      flightID: flight.flightID,
      launchedCount: flight.droneEntityIDs.length,
      droneEntityIDs: [...flight.droneEntityIDs],
      stock: buildManagedDroneStockSnapshot(ledger),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  function engageManagedTransientNpcDroneFlight(
    scene,
    controllerEntity,
    targetEntity,
    options = {},
  ) {
    const controllerID = resolveManagedControllerID(controllerEntity);
    const flightID = String(options.flightID || "").trim();
    const flight = managedNpcDroneFlightsByFlightID.get(flightID) || null;
    if (!scene || !flight || flight.controllerID !== controllerID) {
      return { success: false, errorMsg: "NPC_DRONE_FLIGHT_NOT_FOUND" };
    }
    const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
    const ledger = managedNpcDroneLedgersByControllerID.get(controllerID) || null;
    reapLostManagedDrones(scene, flight, ledger, nowMs);
    if (flight.droneEntityIDs.length <= 0) {
      closeManagedDroneFlight(scene, flight, {
        nowMs,
        reason: "flight_empty",
        outcome: "lost",
        reapLosses: false,
      });
      return { success: false, errorMsg: "NPC_DRONE_FLIGHT_EMPTY" };
    }
    if (!targetEntity || !hasDamageableHealth(targetEntity)) {
      return { success: false, errorMsg: "NPC_DRONE_ENGAGE_TARGET_INVALID" };
    }

    const targetEntityID = toInt(targetEntity.itemID, 0);
    let engagedCount = 0;
    for (const droneEntityID of flight.droneEntityIDs) {
      const droneEntity = scene.getEntityByID(droneEntityID);
      if (!droneEntity) {
        continue;
      }
      // Already shooting the right thing: leave it alone. Re-assigning every tick restarts the
      // approach and the drone never closes to its orbit.
      if (
        toInt(droneEntity.targetID, 0) === targetEntityID &&
        droneEntity.activityState !== STATE_IDLE
      ) {
        engagedCount += 1;
        continue;
      }
      const assignment = assignDroneCombatTask(
        scene,
        droneEntity,
        controllerEntity,
        targetEntity,
        { nowMs, autoAssigned: true },
      );
      if (assignment && assignment.success === true) {
        engagedCount += 1;
      }
    }
    if (engagedCount <= 0) {
      return { success: false, errorMsg: "NPC_DRONE_ENGAGE_FAILED" };
    }
    flight.targetEntityID = targetEntityID;
    markSceneControlledCombatDroneIndexDirty(scene);
    return {
      success: true,
      flightID: flight.flightID,
      engagedCount,
      data: {
        flightID: flight.flightID,
        engagedCount,
        stock: ledger ? buildManagedDroneStockSnapshot(ledger) : null,
      },
    };
  }

  function recallManagedTransientNpcDroneFlight(
    scene,
    controllerEntity,
    options = {},
  ) {
    const controllerID = resolveManagedControllerID(controllerEntity);
    const flightID = String(options.flightID || "").trim();
    const flight = managedNpcDroneFlightsByFlightID.get(flightID) || null;
    if (!flight || flight.controllerID !== controllerID) {
      return { success: false, errorMsg: "NPC_DRONE_FLIGHT_NOT_FOUND" };
    }
    const closed = closeManagedDroneFlight(scene, flight, {
      nowMs: options.nowMs,
      reason: String(options.reason || "recall"),
      outcome: "recalled",
      broadcast: options.broadcast,
    });
    return { success: true, flightID, data: closed };
  }

  function cleanupManagedTransientNpcDroneFlightsForController(
    scene,
    controllerEntityOrID,
    options = {},
  ) {
    const controllerID = resolveManagedControllerID(controllerEntityOrID);
    if (controllerID <= 0) {
      return { success: false, errorMsg: "NPC_DRONE_INVALID_CONTEXT" };
    }
    let closedCount = 0;
    for (const flight of listManagedFlightsForController(controllerID)) {
      closeManagedDroneFlight(scene, flight, {
        nowMs: options.nowMs,
        reason: String(options.reason || "cleanup"),
        outcome: String(options.outcome || "recalled"),
        broadcast: options.broadcast,
      });
      closedCount += 1;
    }
    if (options.forgetStock === true) {
      managedNpcDroneLedgersByControllerID.delete(controllerID);
    }
    return { success: true, data: { closedCount } };
  }

  function exportManagedNpcDroneStock(scene, controllerEntity, options = {}) {
    const controllerID = resolveManagedControllerID(controllerEntity);
    if (controllerID <= 0) {
      return { success: false, errorMsg: "NPC_DRONE_STOCK_INVALID_CONTEXT" };
    }
    const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
    let ledger = managedNpcDroneLedgersByControllerID.get(controllerID) || null;
    if (!ledger) {
      if (options.initialize !== true) {
        return { success: false, errorMsg: "NPC_DRONE_STOCK_NOT_FOUND" };
      }
      const bayEntries = resolveManagedDroneBayEntries(
        controllerEntity,
        options.bayEntries,
      );
      if (bayEntries.length <= 0) {
        return { success: false, errorMsg: "NPC_DRONE_STOCK_NOT_FOUND" };
      }
      ledger = createManagedDroneLedger(controllerEntity, bayEntries, {
        nowMs,
        systemID: scene && scene.systemID,
        stockID: options.stockID,
      });
      managedNpcDroneLedgersByControllerID.set(controllerID, ledger);
    }
    if (options.stockID) {
      ledger.stockID = String(options.stockID);
    }
    ledger.controllerID = controllerID;
    ledger.controllerTypeID = toInt(
      controllerEntity && controllerEntity.typeID,
      ledger.controllerTypeID,
    );
    if (scene) {
      ledger.systemID = toInt(scene.systemID, ledger.systemID);
    }
    return {
      success: true,
      data: { stock: buildManagedDroneStockSnapshot(touchManagedDroneLedger(ledger, nowMs)) },
    };
  }

  function importManagedNpcDroneStock(scene, controllerEntity, snapshot, options = {}) {
    const controllerID = resolveManagedControllerID(controllerEntity);
    if (controllerID <= 0) {
      return { success: false, errorMsg: "NPC_DRONE_STOCK_INVALID_CONTEXT" };
    }
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      !Array.isArray(snapshot.units)
    ) {
      return { success: false, errorMsg: "NPC_DRONE_STOCK_INVALID_SNAPSHOT" };
    }
    const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
    // A crew that dematerialised with drones in space gets them back in the bay, not written off:
    // the flight they were on cannot have survived the hull leaving the grid, and the drones were
    // never destroyed. Only units already recorded lost stay lost.
    const units = snapshot.units.map((rawUnit, unitIndex) => {
      const unit = normalizeManagedDroneUnit(rawUnit, unitIndex);
      if (unit.status !== MANAGED_NPC_DRONE_UNIT_LOST) {
        unit.status = MANAGED_NPC_DRONE_UNIT_AVAILABLE;
        unit.deployedFlightID = "";
        unit.deployedAtMs = 0;
      }
      return unit;
    });
    const ledger = {
      schemaVersion: MANAGED_NPC_DRONE_STOCK_SCHEMA_VERSION,
      stockID: String(
        options.stockID || snapshot.stockID || `npc-drone-stock:${controllerID}`,
      ),
      systemID: toInt(scene && scene.systemID, toInt(snapshot.systemID, 0)),
      controllerID,
      controllerTypeID: toInt(controllerEntity && controllerEntity.typeID, 0),
      definitionSignature: String(
        snapshot.definitionSignature || buildManagedDefinitionSignature(units),
      ),
      createdAtMs: Math.max(0, toInt(snapshot.createdAtMs, nowMs)),
      updatedAtMs: nowMs,
      countByStatus: { available: 0, deployed: 0, lost: 0 },
      units,
    };
    recountManagedDroneStock(ledger);
    managedNpcDroneLedgersByControllerID.set(controllerID, ledger);
    return { success: true, data: { stock: buildManagedDroneStockSnapshot(ledger) } };
  }

  function forgetManagedNpcDroneStock(scene, controllerEntity, options = {}) {
    const controllerID = resolveManagedControllerID(controllerEntity);
    const ledger = controllerID > 0
      ? managedNpcDroneLedgersByControllerID.get(controllerID) || null
      : null;
    if (!ledger) {
      return { success: false, errorMsg: "NPC_DRONE_STOCK_NOT_FOUND" };
    }
    const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
    for (const flight of listManagedFlightsForController(controllerID)) {
      closeManagedDroneFlight(scene, flight, {
        nowMs,
        reason: String(options.reason || "forget"),
        outcome: String(options.outcome || "recalled"),
        broadcast: options.broadcast,
      });
    }
    // Belt and braces: a unit still reading "deployed" here had no flight to close, which means
    // its flight record was lost rather than its drone. It goes back in the bay either way.
    for (const unit of ledger.units) {
      if (unit.status === MANAGED_NPC_DRONE_UNIT_DEPLOYED) {
        unit.status = MANAGED_NPC_DRONE_UNIT_AVAILABLE;
        unit.deployedFlightID = "";
        unit.deployedAtMs = 0;
      }
    }
    touchManagedDroneLedger(ledger, nowMs);
    const stock = buildManagedDroneStockSnapshot(ledger);
    managedNpcDroneLedgersByControllerID.delete(controllerID);
    return { success: true, data: { stock } };
  }

  // Tests only. The ledgers are module state, so one case's controller IDs would otherwise leak
  // into the next.
  function clearManagedNpcDroneState() {
    managedNpcDroneLedgersByControllerID.clear();
    managedNpcDroneFlightsByFlightID.clear();
    managedNpcDroneFlightSequence = 0;
  }


  // A native NPC miner has no ship hangar: its free hold is kept by
  // miningNpcOperations.
  function resolveNpcMiningDestination(controllerEntity) {
    const ops = lazyRequire("../mining/miningNpcOperations");
    const full = ops.getNpcMiningCargoFullState(controllerEntity);
    return { npc: true, availableVolume: full.freeVolumeM3,
      storageSnapshot: { characterID: 0, shipID: controllerEntity.itemID } };
  }

  // Ore a transient NPC drone mines goes straight into its hull's cargo, never
  // onto the drone: stock's recall with a full hold has nothing of it to lose.
  function appendNpcDroneOre(controllerEntity, yieldTypeID, quantity) {
    lazyRequire("../mining/miningNpcOperations")
      .appendNpcMiningCargo(controllerEntity, yieldTypeID, quantity);
  }

  return {
    assignNpcDroneMiningTask,
    spawnTransientNpcDroneWing,
    launchManagedTransientNpcDroneFlight,
    engageManagedTransientNpcDroneFlight,
    recallManagedTransientNpcDroneFlight,
    cleanupManagedTransientNpcDroneFlightsForController,
    exportManagedNpcDroneStock,
    importManagedNpcDroneStock,
    forgetManagedNpcDroneStock,
    getManagedDroneLedger,
    listManagedFlightsForController,
    clearManagedNpcDroneState,
    resolveNpcMiningDestination,
    appendNpcDroneOre,
  };
}

module.exports = { createLuNpcDroneFlights };
