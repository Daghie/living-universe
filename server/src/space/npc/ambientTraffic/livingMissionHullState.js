"use strict";
const { reserveArrivalPoints } = require("../npcArrivalSpacing");

const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const CONDITION_FIELDS = ["conditionState", "damageState", "capacitorChargeRatio",
  "shieldChargeRatio", "armorDamage", "hullDamage"];

function isLooseIce(row, typeID) {
  return !row.moduleID && Number(row.typeID) === Number(typeID);
}

// Called only after custody handoff or confirmed loss, never on route refusal.
// Both snapshots can coexist while a return journey is active.
function clearKnownSpaceIceCargoSnapshots(flight, typeID) {
  if (!(Number(typeID) > 0)) return false;
  let changed = false;
  for (const hulls of [flight.missionJourney?.hulls, flight.journeyHullState]) {
    for (const saved of Object.values(hulls || {})) {
      if (!saved || !Array.isArray(saved.cargo)) continue;
      const cargo = saved.cargo.filter(row => !isLooseIce(row, typeID));
      if (cargo.length !== saved.cargo.length) { saved.cargo = cargo; changed = true; }
    }
  }
  return changed;
}

function createMissionHullState(d) {
  function capture(runtime, flight) {
    const j = flight.missionJourney || (flight.journeyHullState && { hulls: flight.journeyHullState });
    if (!j || !flight.materialized) return;
    const live = new Map(d.getLiveEntities(runtime, flight).map(e => [e.itemID, e]));
    for (const actor of d.getFlightActors(flight)) {
      const entity = live.get(actor.liveEntityID) || d.getStoredHull?.(actor.liveEntityID, flight);
      if (!entity) continue;
      d.captureMiningHold?.(flight, actor, entity);
      const condition = {};
      for (const key of CONDITION_FIELDS) if (entity[key] !== undefined) condition[key] = copy(entity[key]);
      j.hulls[actor.actorID] = { profileID: actor.profileID, typeID: entity.typeID, condition,
        cargo: d.store.listNativeCargoForEntity(entity.itemID),
        modules: d.store.listNativeModulesForEntity(entity.itemID) };
      j.lastPosition = { kind: "coordinates", itemID: 0, radius: 0,
        position: copy(entity.position), direction: copy(entity.direction) };
    }
    d.mark(flight);
  }
  function restore(entity, saved) {
    if (!saved) return;
    if (saved.typeID && Number(saved.typeID) !== Number(entity.typeID)) throw new Error("JOURNEY_HULL_CHANGED");
    Object.assign(entity, copy(saved.condition));
    const modules = d.store.listNativeModulesForEntity(entity.itemID);
    if (modules.length !== (saved.modules || []).length) throw new Error("JOURNEY_FIT_CHANGED");
    const moduleIDs = new Map();
    for (let i = 0; i < modules.length; i++) {
      const prior = (saved.modules || []).find(m => m.flagID === modules[i].flagID);
      if (!prior || Number(prior.typeID) !== Number(modules[i].typeID)) throw new Error("JOURNEY_FIT_CHANGED");
      const next = { ...modules[i] };
      for (const key of ["moduleState", "chargeTypeID", "chargeQuantity", "damage"]) {
        if (prior[key] !== undefined) next[key] = copy(prior[key]);
      }
      d.store.upsertNativeModule(next, { transient: true });
      moduleIDs.set(prior.moduleID, next.moduleID);
    }
    // Loaded charges live in cargo rows too. Replacing only the loose hold
    // would refill every gun at each gate.
    for (const row of d.store.listNativeCargoForEntity(entity.itemID)) d.store.removeNativeCargo(row.cargoID);
    for (const prior of saved.cargo || []) {
      const allocated = d.store.allocateCargoID({ transient: true });
      if (!allocated.success) throw new Error("JOURNEY_CARGO_ID_UNAVAILABLE");
      const result = d.store.upsertNativeCargo({ ...copy(prior), cargoID: allocated.data,
        entityID: entity.itemID, ownerID: entity.ownerID,
        moduleID: prior.moduleID ? moduleIDs.get(prior.moduleID) : prior.moduleID,
        transient: true }, { transient: true });
      if (!result.success) throw new Error("JOURNEY_CARGO_RESTORE_FAILED");
    }
  }
  function spawn(runtime, flight, anchor, options = {}) {
    const scene = runtime.scenes.get(flight.currentSystemID);
    const j = flight.missionJourney;
    const actors = d.getFlightActors(flight).filter(a => !a.pendingIceDestruction &&
      (flight.capsuleerRecoveryID || (!a.capsuleerRecovery && !a.capsuleerDetached)) && !j.casualties.includes(a.actorID));
    if (!scene || !anchor || !actors.length || !d.canMaterialize(flight, options)) return false;
    const spawned = [];
    for (const actor of actors) {
      const saved = j.hulls[actor.actorID];
      if (saved && flight.manufacturerTrip) {
        saved.cargo = [...(saved.cargo || []).filter(row => row.cargoPurpose !== "living_manufacturer_research"),
          ...(d.getResearchCargo?.(flight, actor) || [])];
      }
      const iceTypeID = Number((flight.knownSpaceIceExpedition || flight.gasExpedition)?.typeID);
      if (saved && iceTypeID > 0 && flight.family === "miner") {
        // Actor holds own current ice custody. The snapshot must not resurrect
        // a credited stack at the next gate or on the return trip.
        saved.cargo = [...(saved.cargo || []).filter(row => !isLooseIce(row, iceTypeID)),
          ...(d.getCargo(flight, actor) || []).filter(row => isLooseIce(row, iceTypeID))
            .map(row => ({ ...row, flagID: 5 }))];
      } else if (saved && flight.lowsecExpedition && flight.family === "miner") {
        saved.cargo = [...(saved.cargo || []).filter(row => row.moduleID || !d.isMiningCargo?.(row)),
          ...(d.getCargo(flight, actor) || []).map(row => ({ ...row, flagID: 5 }))];
      }
      const result = d.getService().spawnNativeNpcEntityInSystem(flight.currentSystemID, {
        profileQuery: saved && saved.profileID || actor.profileID,
        entityType: "npc", transient: true, runtimeKind: "nativeAmbient",
        anchorEntity: anchor, operatorKind: d.operatorKind || "livingUniverse", broadcast: false,
        ...(d.operatorID ? { operatorID: d.operatorID(flight) } : {}),
        skipInitialBehaviorTick: true, loadoutSeed: flight.flightID,
        distanceFromSurfaceMeters: 2000 + spawned.length * 1200,
        ownerIDOverride: actor.pilot && actor.pilot.characterID,
        corporationIDOverride: actor.corporationID,
        warFactionIDOverride: actor.factionID,
        ...(actor.pilot?.allianceID ? { allianceIDOverride: actor.pilot.allianceID } : {}),
        cargoOverride: saved ? saved.cargo.filter(row => !row.moduleID) : d.getCargo(flight, actor),
      });
      if (!result.success || !result.data || !result.data.entity) {
        for (const entry of spawned) d.cleanupEntity(entry.entity.itemID);
        return false;
      }
      spawned.push(result.data);
      try {
        restore(result.data.entity, saved);
      } catch (error) {
        for (const entry of spawned) d.cleanupEntity(entry.entity.itemID);
        flight.lastError = error.message;
        return false;
      }
    }
    try {
      const ships = spawned.map(entry => entry.entity);
      const positions = reserveArrivalPoints(scene, ships, ships.map(ship => ship.position), scene.getCurrentSimTimeMs());
      ships.forEach((ship, index) => { ship.position = positions[index]; });
    } catch (error) {
      for (const entry of spawned) d.cleanupEntity(entry.entity.itemID);
      flight.lastError = error.message;
      return false;
    }
    if (!d.adopt(scene, flight, { data: { spawned } }, { ...options, actors })) {
      for (const entry of spawned) d.cleanupEntity(entry.entity.itemID);
      return false;
    }
    return true;
  }
  function restoreGroup(flight, result) {
    if (flight.missionJourney || !flight.journeyHullState) return true;
    try {
      const actors = d.getFlightSortieActors ? d.getFlightSortieActors(flight) : d.getFlightActors(flight);
      for (const [index, entry] of (result.data?.spawned || []).entries()) {
        restore(entry.entity, flight.journeyHullState[actors[index]?.actorID]);
      }
      return true;
    } catch (error) {
      result.errorMsg = error.message;
      return false;
    }
  }
  return { capture, restore, restoreGroup, spawn };
}

module.exports = { createMissionHullState, clearKnownSpaceIceCargoSnapshots };
