"use strict";

// TO-approved real NPC fixture: the original client is attacked by a stock-fit
// native Rifter, with no fabricated threat, lock, capacitor, ammo or first hit.
const assert = require("node:assert/strict");

module.exports = function nativeDroneDefenseAttacker(t, w, clock, victim) {
  const data = require("../../src/space/npc/npcData");
  const { itemTypeIDByName } = require("../../src/space/npc/governance/doctrineAuthoring");
  const profile = data.listNpcProfiles().find(p => p.shipTypeID === itemTypeIDByName("Rifter") &&
    p.profileID.startsWith("living_jita_") && data.getNpcLoadout(p.loadoutID)?.governance);
  assert.ok(profile, "a real authored Rifter NPC profile exists");
  const group = data.listNpcSpawnGroups().find(g => !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => data.getNpcProfile(e.profileID)) &&
    g.entries.reduce((sum, e) => sum + Math.max(1, Number(e.count) || 1), 0) === 1);
  assert.ok(group, "a real single-member NPC spawn group exists");
  const result = w.npc.spawnNpcGroupInSystem(w.miner.currentSystemID, {
    spawnGroupQuery: group.spawnGroupID, profileIDOverrides: [profile.profileID],
    corporationIDOverrides: [1000035], warFactionIDOverrides: [500001],
    runtimeKind: "nativeCombat", transient: true, broadcast: false, skipInitialBehaviorTick: true,
    anchorEntity: victim, distanceFromSurfaceMeters: 1500, spreadMeters: 0,
    spawnStateOverrides: [{ position: { ...victim.position, x: victim.position.x + 1500 }, mode: "STOP" }],
  });
  assert.equal(result.success, true, result.errorMsg);
  const hostile = result.data.spawned[0].entity;
  assert.ok(w.npc.getControllerByEntityID(hostile.itemID));
  w.npc.setBehaviorOverrides(hostile.itemID, { autoAggro: false, autoActivateWeapons: true,
    autoAggroTargetClasses: ["npc"], returnToHomeWhenIdle: false, leashRangeMeters: 0 });
  t.after(() => w.npc.destroyNpcControllerByEntityID(hostile.itemID, { removeContents: true }));
  let receivedRealDamage = false;
  let firstDamageAtMs = null, firstDamageSnapshot = null;
  function start() {
    assert.equal(w.npc.issueManualOrder(hostile.itemID, { type: "attack", targetID: victim.itemID,
      allowWeapons: true, keepLock: true, movementMode: "orbit", orbitDistanceMeters: 1000 }).success, true);
  }
  // Observation only: one bounded snapshot when the existing real hit check
  // first succeeds. This does not invoke admission, issue an order or tick.
  function snapshot(entity) {
    if (!entity) return null;
    const controller = w.npc.getControllerByEntityID(entity.itemID);
    return { entityID: entity.itemID,
      present: w.scene.getEntityByID(entity.itemID) === entity,
      actorID: entity.livingUniverseActorID, flightID: entity.livingUniverseFlightID,
      projectionID: entity.capsuleerProjectionID, systemID: entity.systemID, bubbleID: entity.bubbleID,
      mode: entity.mode, pendingWarp: Boolean(entity.pendingWarp),
      nativeWarpCommand: entity.warpState?.nativeWarpCommand,
      activeWarp: require("../../src/space/destiny/simulation/warpPhase").isEntityInActiveWarp(entity),
      position: entity.position ? { x: entity.position.x, y: entity.position.y, z: entity.position.z } : null,
      lastAggressorID: controller?.lastAggressorID, lastAggressedAtMs: controller?.lastAggressedAtMs,
      currentTargetID: controller?.currentTargetID, preferredTargetID: controller?.preferredTargetID,
      order: controller?.manualOrder ? { orderID: controller.manualOrder.orderID,
        type: controller.manualOrder.type, targetID: controller.manualOrder.targetID } : null };
  }
  function tick() {
    const before = Number(victim.conditionState?.shieldCharge ?? 1);
    w.tick();
    require("../../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(w.scene,
      [hostile.itemID], clock.now);
    if (Number(victim.conditionState?.shieldCharge ?? 1) < before) {
      receivedRealDamage = true;
      if (firstDamageAtMs === null) {
        firstDamageAtMs = w.scene.getCurrentSimTimeMs();
        firstDamageSnapshot = { sceneKey: w.scene.sceneKey, testClockMs: clock.now,
          shieldBefore: before, shieldAfter: Number(victim.conditionState?.shieldCharge ?? 1),
          minerMaterialized: w.miner.materialized, escortMaterialized: w.escort.materialized,
          victim: snapshot(victim),
          escorts: w.escort.entityIDs.slice(0, 5).map(id => snapshot(w.scene.getEntityByID(id))) };
      }
    }
  }
  function proveDamage() {
    console.log("B21_NATIVE_DEFENSE_ATTACKER", JSON.stringify({ profileID: profile.profileID,
      hostileID: hostile.itemID, victimID: victim.itemID, receivedRealDamage,
      firstDamageAtMs, firstDamageSnapshot,
      locks: w.scene.getTargetsForEntity(hostile),
      liveEffects: [...hostile.activeModuleEffects.values()].map(e => ({ targetID: e.targetID, weaponFamily: e.weaponFamily })),
      victimWarp: Boolean(victim.pendingWarp || victim.warpState),
      minerMaterialized: w.miner.materialized, expedition: w.miner.lowsecExpedition?.status }));
    assert.ok(receivedRealDamage, "the actual NPC fired and damaged its client target");
  }
  return { hostile, start, tick, proveDamage };
};
