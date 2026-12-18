"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { engagementTiming: timing } = require("../src/_secondary/livingCombatPilots/engagementTiming");

function transferIssuedRounds(t, f, keepPerModule) {
  const store = require("../src/space/npc/nativeNpcStore");
  const data = require("../src/space/npc/npcData");
  const equipment = require("../src/space/npc/npcEquipment");
  const hull = f.hulls[0], modules = equipment.getNpcWeaponModules(hull);
  const bank = equipment.getNpcWeaponBankGroupForModule(hull, modules[0]);
  assert.ok(bank?.moduleIDs.length > 0);
  const cargo = store.listNativeCargoForEntity(hull.itemID);
  const loaded = cargo.filter(row => bank.moduleIDs.includes(row.moduleID) && row.quantity > 0);
  assert.equal(loaded.length, bank.moduleIDs.length);
  assert.ok(loaded.every(row => row.typeID === loaded[0].typeID));
  const group = data.listNpcSpawnGroups().find(g => !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => data.getNpcProfile(e.profileID)) &&
    g.entries.reduce((sum, e) => sum + Math.max(1, Number(e.count) || 1), 0) === 1);
  const spawned = f.npc.spawnNpcGroupInSystem(f.scene.systemID, {
    spawnGroupQuery: group.spawnGroupID, profileIDOverrides: [f.actors[0].profileID],
    corporationIDOverrides: [hull.corporationID], warFactionIDOverrides: [hull.warFactionID],
    runtimeKind: "nativeAmbient", transient: true, broadcast: false, skipInitialBehaviorTick: true,
    anchorEntity: hull, distanceFromSurfaceMeters: 50_000, spreadMeters: 0,
  });
  assert.equal(spawned.success, true, spawned.errorMsg);
  const carrier = spawned.data.spawned[0].entity;
  f.npc.setBehaviorOverrides(carrier.itemID, { autoAggro: false, autoActivateWeapons: false,
    returnToHomeWhenIdle: false });
  assert.equal(f.npc.issueManualOrder(carrier.itemID, { type: "stop" }).success, true);
  t.after(() => f.npc.destroyNpcControllerByEntityID(carrier.itemID, { removeContents: true }));
  const typeID = loaded[0].typeID;
  const total = () => [hull.itemID, carrier.itemID].flatMap(id => store.listNativeCargoForEntity(id))
    .filter(row => row.typeID === typeID).reduce((sum, row) => sum + row.quantity, 0);
  const before = total();
  const moved = loaded.reduce((sum, row) => sum + row.quantity - keepPerModule, 0);
  for (const row of loaded) {
    const result = keepPerModule > 0
      ? store.upsertNativeCargo({ ...row, quantity: keepPerModule }, { transient: true })
      : store.removeNativeCargo(row.cargoID);
    assert.equal(result.success, true);
  }
  const cargoID = store.allocateCargoID({ transient: true }).data;
  assert.equal(store.upsertNativeCargo({ ...loaded[0], cargoID, entityID: carrier.itemID,
    moduleID: 0, flagID: 5, quantity: moved }, { transient: true }).success, true);
  function refresh() {
    hull.nativeCargoItems = store.buildNativeCargoItems(hull.itemID);
    carrier.nativeCargoItems = store.buildNativeCargoItems(carrier.itemID);
  }
  refresh();
  assert.equal(total(), before, "real issued rounds moved to a second real hull, without creating or deleting ammunition");
  return { modules, bank, before, total, carrier, restore() {
    assert.equal(store.removeNativeCargo(cargoID).success, true);
    for (const row of loaded) assert.equal(store.upsertNativeCargo(row, { transient: true }).success, true);
    refresh();
    assert.equal(total(), before, "the exact same rounds return; this is replenishment, not a simulated timed reload");
  } };
}

function missileProfileName() {
  const data = require("../src/space/npc/npcData");
  const typeID = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Kestrel");
  const profile = data.listNpcProfiles().find(p => p.shipTypeID === typeID &&
    p.profileID.startsWith("living_jita_") && data.getNpcLoadout(p.loadoutID)?.governance);
  assert.ok(profile, "a real authored Kestrel missile fit exists");
  return profile.profileID.slice("living_jita_".length);
}

function observeMissiles(t, f) {
  const launches = [], launch = f.scene.launchMissile;
  t.mock.method(f.scene, "launchMissile", function (attacker, targetID, snapshot, options) {
    const result = launch.call(this, attacker, targetID, snapshot, options);
    if (attacker.itemID === f.hulls[0].itemID) launches.push({ atMs: f.clock.now,
      success: result.success && Boolean(result.data?.entity), targetID,
      bankCount: options.launchModules?.length || 1 });
    return result;
  });
  return launches;
}

test("P1 a real single-launcher initial-empty request is NO_AMMO; the owner later launches with returned physical stock", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, controlledRange: false, ordered: true, episode: "empty-missile", profileName: missileProfileName() });
  const supply = transferIssuedRounds(t, f, 0), launches = observeMissiles(t, f);
  const module = supply.modules.find(item => item.itemID === supply.bank.masterModuleID);
  const direct = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene)
    .activateGenericModule(f.hulls[0], module, null, { targetID: f.target.itemID,
      activationHint: "weapon", bankModuleIDs: [module.itemID] });
  assert.equal(direct.success, false);
  assert.equal(direct.errorMsg, "NO_AMMO");
  for (let tick = 0; tick < 32; tick++) f.step();
  assert.deepEqual(launches, []);
  assert.equal(timing.inspect(f.controllers[0]).completed & 4, 0);
  assert.equal([...f.hulls[0].activeModuleEffects.values()].filter(e => e.weaponFamily).length, 0);
  supply.restore();
  for (let tick = 0; tick < 48 && !launches.some(row => row.success); tick++) f.step();
  assert.ok(launches.some(row => row.success));
  assert.ok(timing.inspect(f.controllers[0]).completed & 4);
  console.log("B21_EMPTY_MISSILE", JSON.stringify({ error: direct.errorMsg, launches,
    record: timing.inspect(f.controllers[0]), note: "single native failure; ordinary owner later launches its authored bank" }));
});

test("P1 a real grouped missile last round keeps physical queued reload and later native projectile launches", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, controlledRange: false, ordered: true, episode: "group-missile-reload", profileName: missileProfileName() });
  const hull = f.hulls[0], store = require("../src/space/npc/nativeNpcStore");
  const equipment = require("../src/space/npc/npcEquipment");
  const modules = equipment.getNpcWeaponModules(hull);
  const bank = equipment.getNpcWeaponBankGroupForModule(hull, modules[0]);
  assert.ok(bank?.moduleIDs.length > 1);
  const loaded = store.listNativeCargoForEntity(hull.itemID).filter(row => bank.moduleIDs.includes(row.moduleID));
  const reserve = loaded.find(row => row.moduleID !== bank.masterModuleID);
  const total = loaded.reduce((sum, row) => sum + row.quantity, 0);
  for (const row of loaded) assert.equal(store.upsertNativeCargo({ ...row,
    ...(row === reserve ? { moduleID: 0, flagID: 5, quantity: total - loaded.length + 1 } : { quantity: 1 })
  }, { transient: true }).success, true);
  hull.nativeCargoItems = store.buildNativeCargoItems(hull.itemID);
  const launches = observeMissiles(t, f);
  for (let tick = 0; tick < 100 && !launches.some(row => row.success); tick++) f.step();
  assert.ok(launches.some(row => row.success && row.bankCount > 1));
  const firstAt = launches.find(row => row.success).atMs;
  const state = [...hull.activeModuleEffects.values()].find(effect => effect.pendingMissileBankReloads?.length);
  assert.ok(state, "the genuine grouped missile carrier remains owned by the native effect");
  const reloads = state.pendingMissileBankReloads.map(row => ({ ...row }));
  assert.ok(reloads.every(row => row.source === "nativeNpc" && row.virtualReserve === false));
  assert.ok(timing.inspect(f.controllers[0]).completed & 4);
  const completeAt = Math.max(...reloads.map(row => row.completeAtMs));
  while (f.clock.now < completeAt + 15_000 && !launches.some(row => row.success && row.atMs >= completeAt)) f.step();
  assert.ok(launches.some(row => row.success && row.atMs > firstAt && row.atMs >= completeAt));
  console.log("B21_GROUP_MISSILE_RELOAD", JSON.stringify({ firstAt, reloads, launches,
    record: timing.inspect(f.controllers[0]) }));
});

test("P1 a real final stock round without physical reserve consumes its slot and preserves the existing native virtual reload", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, controlledRange: false, ordered: true, episode: "last-round-no-reserve" });
  const supply = transferIssuedRounds(t, f, 1);
  const outcomes = [], activate = f.scene.activateGenericModule;
  t.mock.method(f.scene, "activateGenericModule", function (session, item, effect, options) {
    const result = activate.call(this, session, item, effect, options);
    if (Number(session?._space?.shipID) === f.hulls[0].itemID && options?.activationHint === "weapon")
      outcomes.push({ atMs: f.clock.now, success: result.success,
        stopReason: result.data?.effectState?.stopReason,
        deactivatedAtMs: result.data?.effectState?.deactivatedAtMs,
        // Stock 261115.2 queues a turret's reload as pendingLocalReload (a launcher's stays pendingMissileReload).
        virtualReload: (result.data?.effectState?.pendingLocalReload ||
          result.data?.effectState?.pendingMissileReload)?.virtualReserve === true });
    return result;
  });
  for (let tick = 0; tick < 100 && !f.recording.cycles.length; tick++) f.step();
  const record = timing.inspect(f.controllers[0]);
  console.log("B21_LAST_ROUND_NO_RESERVE", JSON.stringify({ record, outcomes,
    cycles: f.recording.cycles, damage: f.recording.damage, ammunitionBefore: supply.before,
    ammunitionAfter: supply.total(), bankCount: supply.bank.moduleIDs.length,
    liveEffects: f.hulls[0].activeModuleEffects.size }));
  assert.ok(f.recording.cycles.length > 0);
  assert.ok(f.recording.damage.length > 0);
  assert.ok(outcomes.some(row => row.virtualReload),
    "the unchanged native engine supplies virtual reserve rather than terminally removing this carrier");
  assert.ok(record.completed & 4, "actual first fire consumes the slot when the real magazine is exhausted");
});

test("P1 real initial-empty native activation is NO_AMMO without a carrier or slot; physical replenishment later fires", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, controlledRange: false, ordered: true, episode: "initial-empty" });
  const supply = transferIssuedRounds(t, f, 0);
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  const direct = port.activateGenericModule(f.hulls[0], supply.modules[0], null,
    { targetID: f.target.itemID, activationHint: "weapon", bankModuleIDs: supply.bank.moduleIDs });
  assert.equal(direct.success, false);
  assert.equal(direct.errorMsg, "NO_AMMO", "the unchanged native engine rejects before it queues any initial cycle or reload");
  assert.equal(f.hulls[0].activeModuleEffects.size, 0);
  for (let tick = 0; tick < 80; tick++) f.step();
  assert.equal(f.recording.cycles.length, 0);
  assert.equal(f.recording.damage.length, 0);
  assert.equal(timing.inspect(f.controllers[0]).completed & 4, 0);
  const attempts = f.recording.requests.filter(row => row.weapon);
  assert.ok(attempts.length <= 8, "the empty bank does not create a per-think retry loop");
  supply.restore();
  for (let tick = 0; tick < 40 && !f.recording.cycles.length; tick++) f.step();
  assert.ok(f.recording.cycles.length > 0);
  assert.ok(timing.inspect(f.controllers[0]).completed & 4);
  console.log("B21_INITIAL_EMPTY", JSON.stringify({ nativeError: direct.errorMsg,
    failedRequests: attempts, laterFirstCycle: f.recording.cycles[0], record: timing.inspect(f.controllers[0]),
    note: "physical stock replenishment is distinct from the separately proved native queued reload" }));
});

test("P1 native last round is an actual first shot and retains native automatic reload", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, controlledRange: false, ordered: true, episode: "last-round-reload" });
  const hull = f.hulls[0], controller = f.controllers[0];
  const store = require("../src/space/npc/nativeNpcStore");
  const equipment = require("../src/space/npc/npcEquipment");
  const modules = equipment.getNpcWeaponModules(hull);
  const bank = equipment.getNpcWeaponBankGroupForModule(hull, modules[0]);
  assert.ok(bank?.moduleIDs.length >= 2, "real authored grouped gun bank");
  const cargo = store.listNativeCargoForEntity(hull.itemID);
  const loaded = cargo.filter(c => bank.moduleIDs.includes(c.moduleID) && c.quantity > 0);
  assert.equal(loaded.length, bank.moduleIDs.length);
  assert.ok(loaded.every(c => c.typeID === loaded[0].typeID));
  const master = loaded.find(c => c.moduleID === bank.masterModuleID);
  const reserve = loaded.find(c => c !== master);
  const total = loaded.reduce((sum, c) => sum + c.quantity, 0);
  // Redistribute existing stock-issued rounds, without creating ammo or IDs.
  for (const row of loaded) assert.equal(store.upsertNativeCargo({ ...row,
    ...(row === reserve ? { moduleID: 0, flagID: 5, quantity: total - loaded.length + 1 }
      : { quantity: 1 }) }, { transient: true }).success, true);
  hull.nativeCargoItems = store.buildNativeCargoItems(hull.itemID);
  assert.equal(store.listNativeCargoForEntity(hull.itemID).filter(c => c.typeID === master.typeID)
    .reduce((sum, c) => sum + c.quantity, 0),
  cargo.filter(c => c.typeID === master.typeID).reduce((sum, c) => sum + c.quantity, 0));
  let firstAt = 0, firstRecord = null, firstReload = false;
  for (let index = 0; index < 240; index++) {
    f.step();
    if (!firstAt && f.recording.cycles.length) {
      firstAt = f.clock.now;
      firstRecord = timing.inspect(controller);
      firstReload = [...hull.activeModuleEffects.values()].some(e =>
        e.pendingMissileReload || e.pendingMissileBankReloads || e.pendingLocalReload);
    }
  }
  console.log("B21_NATIVE_LAST_ROUND", JSON.stringify({ firstAt, firstRecord, firstReload,
    cycles: f.recording.cycles, damage: f.recording.damage,
    weaponRequests: f.recording.requests.filter(r => r.weapon),
    finalCargo: store.listNativeCargoForEntity(hull.itemID).map(c =>
      ({ moduleID: c.moduleID, quantity: c.quantity, typeID: c.typeID })) }));
  assert.ok(firstAt, "the bank actually executes its stock-issued last round");
  assert.ok(firstRecord.completed & 4, "the actual first shot consumes its flight slot despite queued reload");
  assert.equal(firstReload, true, "the real first shot leaves its native reload alive");
  assert.ok(f.recording.cycles.some(c => c.atMs > firstAt + 10_000),
    "native reload completes and later native cycles resume");
});

test("P1 real no-cap cycles consume no slot and retry at native maintenance cadence", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, controlledRange: false, ordered: true, episode: "no-cap-retry" });
  const hull = f.hulls[0], controller = f.controllers[0];
  while (!timing.inspect(controller)?.weaponAtMs && f.clock.now < f.startAtMs + 20_000) f.step();
  const armed = timing.inspect(controller);
  assert.ok(armed.weaponAtMs > f.clock.now);
  assert.equal(f.recording.cycles.length, 0);
  f.clock.now = armed.weaponAtMs;
  const cap = require("../src/space/runtime/entityCapacitor");
  const executor = require("../src/space/npc/npcBehaviorLoop").__testing.npcCombatExecution;
  const attempts = f.recording.requests.length;
  const startedAt = f.clock.now;
  for (let tick = 0; tick <= 30; tick++) {
    f.clock.now = startedAt + tick * 100;
    cap.setEntityCapacitorRatio(hull, 0);
    executor.execute({ scene: f.scene, entity: hull, controller,
      behaviorProfile: controller.behaviorOverrides, desiredTarget: f.target,
      intent: { lanes: { lock: true, weapons: true, hostiles: true, assist: false } },
      drifterEngagement: {}, capitalEngagement: null, movementDirective: {}, now: f.clock.now,
      combatMaintenanceTargetChanged: false });
  }
  const requests = f.recording.requests.slice(attempts).filter(r => r.weapon);
  const failed = timing.inspect(controller);
  console.log("B21_NATIVE_NO_CAP", JSON.stringify({ requests, phase: failed,
    cycles: f.recording.cycles, damage: f.recording.damage, elapsedMs: f.clock.now - startedAt }));
  assert.ok(requests.length > 0 && requests.length <= 2);
  assert.ok(requests.slice(1).every((r, i) => r.atMs - requests[i].atMs >= 2500));
  assert.equal(f.recording.cycles.length, 0);
  assert.equal(f.recording.damage.length, 0);
  assert.equal(failed.completed & 4, 0);
  assert.equal(failed.weaponAtMs, armed.weaponAtMs);
  cap.setEntityCapacitorRatio(hull, 1);
  for (let tick = 0; tick < 32 && !f.recording.cycles.length; tick++) f.step();
  assert.ok(f.recording.cycles.length > 0, "the same capable opening later fires after cap restoration");
  assert.ok(timing.inspect(controller).completed & 4);
});

test("P1 completed real opening adds zero timing charge classifications on a later inactive-bank maintenance attempt", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, controlledRange: false, ordered: true, episode: "charge-classification" });
  const hull = f.hulls[0];
  const counts = { directReads: 0, forwardedReads: 0, forwardedCopies: 0,
    nativeReads: 0, nativeCopies: 0 };
  // Attribute only the timing owner's direct read or its former forwarding
  // getter/copy. Native range, activation and reload providers still run and
  // remain separately visible; no provider is stubbed or suppressed.
  function timingForward(stack) {
    const frames = stack.split("\n");
    const loaded = frames.findIndex(frame => frame.includes("getNpcLoadedChargeForModule"));
    return loaded >= 0 && Boolean(frames[loaded + 1]?.includes("npcModuleLanes.js"));
  }
  const watched = new WeakSet();
  function watch(items) {
    if (Array.isArray(items) && !watched.has(items)) {
      watched.add(items);
      Object.defineProperty(items, "map", { configurable: true, value: function (...args) {
        if (timingForward(new Error().stack)) counts.forwardedCopies++;
        else counts.nativeCopies++;
        return Array.prototype.map.apply(this, args);
      } });
    }
    return items;
  }
  let cargo = watch(hull.nativeCargoItems);
  Object.defineProperty(hull, "nativeCargoItems", { configurable: true, enumerable: true,
    get() {
      const stack = new Error().stack;
      if ((stack.split("\n")[2] || "").includes("npcModuleLanes.js")) counts.directReads++;
      else if (timingForward(stack)) counts.forwardedReads++;
      else counts.nativeReads++;
      return cargo;
    }, set(value) { cargo = watch(value); } });
  for (let tick = 0; tick < 100 && !f.recording.cycles.length; tick++) f.step();
  assert.ok(f.recording.cycles.length);
  assert.ok(timing.inspect(f.controllers[0]).completed & 4);
  assert.ok(counts.directReads + counts.forwardedReads > 0, "the real unfinished attempt exercised classification");
  const unfinished = { ...counts }, beforeCycles = f.recording.cycles.length;
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  for (const effect of [...hull.activeModuleEffects.values()]) if (effect.weaponFamily)
    port.deactivateGenericModule(hull, effect.moduleID, { reason: "npc", deferUntilCycle: false });
  for (const key of Object.keys(counts)) counts[key] = 0;
  const beforeRequests = f.recording.requests.filter(row => row.weapon).length;
  for (let tick = 0; tick < 48 && f.recording.cycles.length === beforeCycles; tick++) f.step();
  const laterRequests = f.recording.requests.filter(row => row.weapon).length - beforeRequests;
  assert.ok(laterRequests > 0, "a real inactive bank reached native activation maintenance again");
  assert.ok(f.recording.cycles.length > beforeCycles);
  console.log("B21_CHARGE_CLASSIFICATION", JSON.stringify({ unfinished,
    completed: counts, unfinishedReads: unfinished.directReads + unfinished.forwardedReads,
    completedReads: counts.directReads + counts.forwardedReads, laterRequests,
    beforeCycles, cycles: f.recording.cycles.length }));
  assert.equal(counts.directReads, 0, "completed timing adds no direct charge/cargo read");
  assert.equal(counts.forwardedReads, 0, "completed timing adds no forwarding charge-accessor reads");
  assert.equal(counts.forwardedCopies, 0, "completed timing adds no forwarding native cargo copies");
  assert.ok(counts.nativeReads > 0 && counts.nativeCopies > 0,
    "the real range/activation owners still perform their necessary native charge work");
});
