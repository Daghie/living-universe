"use strict";

// Pilot brain, stay alive: the rules and the per-hull driver, with
// a fake scene. No server needed.

const assert = require("node:assert/strict");
const test = require("node:test");

const brain = require("../src/_secondary/pilotBrain/pilotBrain");

const { KIND, THRESHOLDS: T } = brain;

// ---- module classification ----

test("classify: active tank, booster and propulsion effects; passive ones are not modules to run", () => {
  const kind = (...effects) => (brain.classifyEffects(effects) || {}).kind || null;
  const active = (name) => ({ name, effectCategoryID: 1 });
  assert.equal(kind(active("loPower"), active("armorRepair")), KIND.ARMOR_REPAIR);
  assert.equal(kind(active("fueledArmorRepair")), KIND.ARMOR_REPAIR);
  assert.equal(kind(active("shieldBoosting")), KIND.SHIELD_BOOST);
  assert.equal(kind(active("fueledShieldBoosting")), KIND.SHIELD_BOOST);
  assert.equal(kind(active("powerBooster")), KIND.CAP_BOOSTER);
  assert.equal(kind(active("modifyActiveArmorResonancePostPercent")), KIND.HARDENER);
  assert.equal(kind(active("modifyActiveShieldResonancePostPercent")), KIND.HARDENER);
  assert.equal(kind(active("modifyActiveShieldResonanceAndNullifyPassiveResonance")), KIND.HARDENER);
  assert.equal(kind(active("adaptiveArmorHardener")), KIND.HARDENER);
  assert.equal(kind(active("moduleBonusAssaultDamageControl")), KIND.DAMAGE_CONTROL);
  assert.equal(kind(active("moduleBonusAfterburner")), KIND.AFTERBURNER);
  assert.equal(kind(active("moduleBonusMicrowarpdrive")), KIND.MICROWARPDRIVE);
  // Damage Control II's damageControl effect is an online (4) effect: no activation.
  assert.equal(kind({ name: "damageControl", effectCategoryID: 4 }), null);
  assert.equal(kind({ name: "modifyArmorResonancePostPercent", effectCategoryID: 4 }), null);
  assert.equal(kind(active("targetAttack")), null);
  const fueled = brain.classifyEffects([active("fueledArmorRepair")]);
  assert.equal(fueled.fueled, true);
  assert.equal(fueled.effectName, "fueledArmorRepair");
});

// ---- tank rules ----

test("repair: starts on meaningful damage, stops when full, holds between (hysteresis)", () => {
  const armor = (fraction) => ({ shield: 1, armor: fraction });
  assert.equal(brain.wantsRepair(KIND.ARMOR_REPAIR, armor(0.9), false), false, "light damage: stays off");
  assert.equal(brain.wantsRepair(KIND.ARMOR_REPAIR, armor(0.84), false), true, "below the start fraction");
  assert.equal(brain.wantsRepair(KIND.ARMOR_REPAIR, armor(0.9), true), true, "running: keeps going between the marks");
  assert.equal(brain.wantsRepair(KIND.ARMOR_REPAIR, armor(1), true), false, "full: stops");
  const shield = (fraction) => ({ shield: fraction, armor: 1 });
  assert.equal(brain.wantsRepair(KIND.SHIELD_BOOST, shield(0.8), false), false);
  assert.equal(brain.wantsRepair(KIND.SHIELD_BOOST, shield(0.7), false), true);
  assert.equal(brain.wantsRepair(KIND.SHIELD_BOOST, shield(0.97), true), true);
  assert.equal(brain.wantsRepair(KIND.SHIELD_BOOST, shield(0.99), true), false);
  // Each repairer reads its own layer.
  assert.equal(brain.wantsRepair(KIND.SHIELD_BOOST, armor(0.1), false), false);
});

test("layer fractions read the ship condition state", () => {
  assert.deepEqual(brain.layerFractions({ shieldCharge: 0.5, armorDamage: 0.25, damage: 0.1 }), { shield: 0.5, armor: 0.75, structure: 0.9 });
  assert.deepEqual(brain.layerFractions(undefined), { shield: 1, armor: 1, structure: 1 });
});

test("tank layer: the layer a fitted local repairer works on, else the one with more hit points", () => {
  assert.equal(brain.resolveTankLayer([KIND.ARMOR_REPAIR, KIND.HARDENER], { shield: 9000, armor: 1000 }), "armor");
  assert.equal(brain.resolveTankLayer([KIND.SHIELD_BOOST], { shield: 100, armor: 5000 }), "shield");
  assert.equal(brain.resolveTankLayer([KIND.HARDENER], { shield: 5000, armor: 1000 }), "shield");
  assert.equal(brain.resolveTankLayer([KIND.HARDENER], { shield: 1000, armor: 5000 }), "armor");
  assert.equal(brain.resolveTankLayer([KIND.ARMOR_REPAIR, KIND.SHIELD_BOOST], { shield: 5000, armor: 1000 }), "shield", "both: more hit points");
  assert.equal(brain.resolveTankLayer([], null), "armor", "nothing known: armor");
});

test("danger: tank layer below its fraction, or structure below 90 %", () => {
  const full = { shield: 1, armor: 1, structure: 1 };
  assert.equal(brain.isInDanger(full, "armor"), false);
  assert.equal(brain.isInDanger({ ...full, armor: T.damageControlArmorBelow - 0.01 }, "armor"), true);
  assert.equal(brain.isInDanger({ ...full, armor: T.damageControlArmorBelow + 0.01 }, "armor"), false);
  assert.equal(brain.isInDanger({ ...full, shield: 0.01 }, "armor"), false, "an armor tank does not care about its shield");
  assert.equal(brain.isInDanger({ ...full, shield: T.damageControlShieldBelow - 0.01 }, "shield"), true);
  assert.equal(brain.isInDanger({ ...full, shield: T.damageControlShieldBelow + 0.01, armor: 0.1 }, "shield"), false);
  assert.equal(brain.isInDanger({ ...full, structure: T.damageControlStructureBelow - 0.01 }, "shield"), true);
  assert.equal(brain.isInDanger({ ...full, structure: T.damageControlStructureBelow + 0.01 }, "armor"), false);
});

test("in a fight: a target, or aggression / lost HP within the fight memory", () => {
  assert.equal(brain.isInFight({ hasTarget: true, nowMs: 1 }), true);
  assert.equal(brain.isInFight({ hasTarget: false, nowMs: 100_000, lastAggressedAtMs: 100_000 - T.fightMemoryMs + 1 }), true);
  assert.equal(brain.isInFight({ hasTarget: false, nowMs: 100_000, lastDamagedAtMs: 100_000 - 1000 }), true);
  assert.equal(brain.isInFight({ hasTarget: false, nowMs: 100_000, lastAggressedAtMs: 100_000 - T.fightMemoryMs }), false);
  assert.equal(brain.isInFight({ hasTarget: false, nowMs: 100_000 }), false);
});

function snapshot(overrides = {}) {
  return {
    nowMs: 1_000_000,
    layers: { shield: 1, armor: 1 },
    cap: { ratio: 1, amount: 1000 },
    inFight: false,
    movement: { allowed: false },
    modules: [],
    ...overrides,
  };
}

const ids = (steps) => steps.map((step) => step.moduleID);

test("decide: armor repairer on when damaged, off (at its cycle end) when full", () => {
  const rep = { moduleID: 11, kind: KIND.ARMOR_REPAIR, capNeed: 40 };
  let plan = brain.decide(snapshot({ layers: { shield: 1, armor: 0.6 }, modules: [{ ...rep, running: false }] }));
  assert.deepEqual(ids(plan.activate), [11]);
  plan = brain.decide(snapshot({ layers: { shield: 1, armor: 0.9 }, modules: [{ ...rep, running: true }] }));
  assert.deepEqual(plan.activate, []);
  assert.deepEqual(plan.deactivate, []);
  plan = brain.decide(snapshot({ layers: { shield: 1, armor: 1 }, modules: [{ ...rep, running: true }] }));
  assert.deepEqual(ids(plan.deactivate), [11]);
  assert.equal(plan.deactivate[0].defer, true, "the cycle in flight still lands");
  // A module already stopping or waiting out a refusal is left alone.
  plan = brain.decide(snapshot({ layers: { shield: 1, armor: 0.5 }, modules: [{ ...rep, running: false, stopping: true }] }));
  assert.deepEqual(plan.activate, []);
  plan = brain.decide(snapshot({ layers: { shield: 1, armor: 0.5 }, modules: [{ ...rep, running: false, retryAtMs: 1_000_001 }] }));
  assert.deepEqual(plan.activate, []);
  // Nothing starts in warp.
  plan = brain.decide(snapshot({ inWarp: true, layers: { shield: 1, armor: 0.5 }, modules: [{ ...rep, running: false }] }));
  assert.deepEqual(plan.activate, []);
});

test("decide: no repair cycle the capacitor cannot pay for; two repairers share what there is", () => {
  const rep = (moduleID) => ({ moduleID, kind: KIND.ARMOR_REPAIR, capNeed: 60, running: false });
  let plan = brain.decide(snapshot({ layers: { shield: 1, armor: 0.5 }, cap: { ratio: 0.05, amount: 50 }, modules: [rep(1)] }));
  assert.deepEqual(plan.activate, []);
  plan = brain.decide(snapshot({ layers: { shield: 1, armor: 0.5 }, cap: { ratio: 0.1, amount: 100 }, modules: [rep(1), rep(2)] }));
  assert.deepEqual(ids(plan.activate), [1], "only the cycle the capacitor covers");
});

test("decide: hardeners run in a fight only; assault damage control waits for danger", () => {
  const modules = [
    { moduleID: 21, kind: KIND.HARDENER, running: false },
    { moduleID: 22, kind: KIND.DAMAGE_CONTROL, running: false },
  ];
  // A fight that has only just started: the hardener goes on, the damage control stays off.
  assert.deepEqual(ids(brain.decide(snapshot({ inFight: true, modules })).activate), [21]);
  assert.deepEqual(brain.decide(snapshot({ inFight: false, modules })).activate, []);
  const running = modules.map((module) => ({ ...module, running: true }));
  assert.deepEqual(brain.decide(snapshot({ inFight: true, modules: running })).deactivate, []);
  const off = brain.decide(snapshot({ inFight: false, modules: running }));
  assert.deepEqual(ids(off.deactivate), [21, 22]);
  assert.ok(off.deactivate.every((step) => step.defer === true));
});

test("decide: assault damage control fires in danger, by the hull's tank layer", () => {
  const dc = [{ moduleID: 22, kind: KIND.DAMAGE_CONTROL, running: false }];
  const fire = (layers, tankLayer, extra = {}) => ids(brain.decide(snapshot({ inFight: true, tankLayer, layers, modules: dc, ...extra })).activate);
  const full = { shield: 1, armor: 1, structure: 1 };
  assert.deepEqual(fire({ ...full, armor: 0.5 }, "armor"), [], "half armor is not danger");
  assert.deepEqual(fire({ ...full, armor: 0.3 }, "armor"), [22]);
  assert.deepEqual(fire({ ...full, shield: 0.1, armor: 0.9 }, "armor"), [], "an armor tank ignores a stripped shield");
  assert.deepEqual(fire({ ...full, shield: 0.3 }, "shield"), [], "30 % shield is not danger for a shield tank");
  assert.deepEqual(fire({ ...full, shield: 0.2 }, "shield"), [22]);
  assert.deepEqual(fire({ ...full, structure: 0.85 }, "shield"), [22], "structure damage is danger for any tank");
  // Danger counts even with no fight memory; a module already on or stopping is left alone.
  assert.deepEqual(fire({ ...full, armor: 0.1 }, "armor", { inFight: false }), [22]);
  const on = brain.decide(snapshot({ tankLayer: "armor", layers: { ...full, armor: 0.1 }, modules: [{ ...dc[0], running: true }], inFight: true }));
  assert.deepEqual(on.activate.concat(on.deactivate), []);
});

test("decide: capacitor booster runs while the capacitor is low and it has charges", () => {
  const booster = { moduleID: 31, kind: KIND.CAP_BOOSTER, hasCharge: true };
  assert.deepEqual(ids(brain.decide(snapshot({ cap: { ratio: 0.3, amount: 300 }, modules: [{ ...booster, running: false }] })).activate), [31]);
  assert.deepEqual(brain.decide(snapshot({ cap: { ratio: 0.5, amount: 500 }, modules: [{ ...booster, running: false }] })).activate, []);
  assert.deepEqual(brain.decide(snapshot({ cap: { ratio: 0.1, amount: 100 }, modules: [{ ...booster, hasCharge: false, running: false }] })).activate, []);
  assert.deepEqual(brain.decide(snapshot({ cap: { ratio: 0.6, amount: 600 }, modules: [{ ...booster, running: true }] })).deactivate, []);
  assert.deepEqual(ids(brain.decide(snapshot({ cap: { ratio: 0.85, amount: 850 }, modules: [{ ...booster, running: true }] })).deactivate), [31]);
});

// ---- propulsion ----

const orbit = (fields = {}) => ({ allowed: true, mode: "orbit", hasTarget: true, desiredRangeMeters: 20_000, ...fields });

test("propulsion: needs the supervisor's useChasePropulsion intent and something to move for", () => {
  assert.equal(brain.propulsionWanted(orbit({ allowed: false, surfaceDistanceMeters: 90_000 }), false), false);
  assert.equal(brain.propulsionWanted(orbit({ blocked: true, surfaceDistanceMeters: 90_000 }), false), false);
  assert.equal(brain.propulsionWanted({ allowed: true, mode: "hold" }, true), false);
  assert.equal(brain.propulsionWanted({ allowed: true, mode: "stop" }, true), false);
  assert.equal(brain.propulsionWanted(orbit({ hasTarget: false, surfaceDistanceMeters: null }), true), false);
  assert.equal(brain.propulsionWanted({ allowed: true, mode: "flee" }, false), true);
});

test("propulsion: closing range, with the default bands and with the profile's chase distances", () => {
  // Wanted 20 km: on beyond 30 km, off within 23 km, holds between.
  assert.equal(brain.propulsionWanted(orbit({ surfaceDistanceMeters: 31_000 }), false), true);
  assert.equal(brain.propulsionWanted(orbit({ surfaceDistanceMeters: 26_000 }), false), false);
  assert.equal(brain.propulsionWanted(orbit({ surfaceDistanceMeters: 26_000 }), true), true);
  assert.equal(brain.propulsionWanted(orbit({ surfaceDistanceMeters: 22_000 }), true), false);
  // The supervisor's own band wins.
  const tuned = { activateMeters: 50_000, deactivateMeters: 40_000 };
  assert.equal(brain.propulsionWanted(orbit({ ...tuned, surfaceDistanceMeters: 45_000 }), false), false);
  assert.equal(brain.propulsionWanted(orbit({ ...tuned, surfaceDistanceMeters: 51_000 }), false), true);
  assert.equal(brain.propulsionWanted(orbit({ ...tuned, surfaceDistanceMeters: 39_000 }), true), false);
});

test("propulsion: opening range when far inside the wanted range", () => {
  assert.equal(brain.propulsionWanted(orbit({ surfaceDistanceMeters: 10_000 }), false), true, "10 km short of 20 km");
  assert.equal(brain.propulsionWanted(orbit({ surfaceDistanceMeters: 15_000 }), true), true, "still 5 km short");
  assert.equal(brain.propulsionWanted(orbit({ surfaceDistanceMeters: 18_000 }), true), false, "near enough");
  assert.equal(brain.propulsionWanted(orbit({ surfaceDistanceMeters: 15_000 }), false), false, "not worth starting");
});

test("propulsion: brawlers and tacklers keep it on while orbiting close", () => {
  const brawl = orbit({ desiredRangeMeters: 2_500 });
  assert.equal(brain.propulsionWanted({ ...brawl, surfaceDistanceMeters: 2_400 }, false), true);
  assert.equal(brain.propulsionWanted({ ...brawl, mode: "follow", surfaceDistanceMeters: 2_400 }, true), false);
});

test("propulsion: a brawl orbit is afterburner work; a microwarpdrive only makes range", () => {
  const mwd = { moduleID: 41, kind: KIND.MICROWARPDRIVE };
  const ab = { moduleID: 42, kind: KIND.AFTERBURNER };
  const brawl = orbit({ desiredRangeMeters: 2_500, surfaceDistanceMeters: 2_400 });
  assert.equal(brain.propulsionNeed(brawl, false), "brawl");
  // MWD-only fit holding a tight orbit: it does not start, and a running one goes.
  assert.deepEqual(brain.decide(snapshot({ movement: brawl, modules: [{ ...mwd, running: false }] })).activate, []);
  let plan = brain.decide(snapshot({ movement: brawl, modules: [{ ...mwd, running: true }] }));
  assert.deepEqual(ids(plan.deactivate), [41]);
  assert.equal(plan.deactivate[0].reason, "no-range-to-make");
  // With both fitted, the afterburner holds the orbit.
  plan = brain.decide(snapshot({ movement: brawl, modules: [{ ...ab, running: false }, { ...mwd, running: false }] }));
  assert.deepEqual(ids(plan.activate), [42]);
  // Far out of range the MWD closes, and keeps closing until inside its off band.
  const far = orbit({ desiredRangeMeters: 2_500, surfaceDistanceMeters: 30_000 });
  assert.deepEqual(ids(brain.decide(snapshot({ movement: far, modules: [{ ...mwd, running: false }] })).activate), [41]);
  const closing = orbit({ desiredRangeMeters: 2_500, surfaceDistanceMeters: 8_000 });
  assert.deepEqual(brain.decide(snapshot({ movement: closing, modules: [{ ...mwd, running: true }] })).deactivate, []);
});

test("propulsion: a hull aligning to warp (mode WARP, effectStamp -1) runs none", () => {
  const entity = { position: { x: 0, y: 0, z: 0 }, mode: "WARP", effectStamp: -1 };
  const movement = brain.describeMovement(entity, {
    behaviorProfile: { useChasePropulsion: true },
    target: { itemID: 1 },
    surfaceDistanceMeters: 60_000,
  });
  assert.equal(movement.blocked, true);
  assert.equal(brain.propulsionWanted(movement, true), false);
});

test("propulsion: goto flies to a line station and stops there", () => {
  const goto = (gotoDistanceMeters) => ({ allowed: true, mode: "goto", hasTarget: true, gotoDistanceMeters });
  assert.equal(brain.propulsionWanted(goto(30_000), false), true);
  assert.equal(brain.propulsionWanted(goto(5_000), false), false);
  assert.equal(brain.propulsionWanted(goto(5_000), true), true);
  assert.equal(brain.propulsionWanted(goto(1_000), true), false, "on station: off");
  assert.equal(brain.propulsionWanted(goto(null), true), false);
});

test("decide: one propulsion module, microwarpdrive first, dropped on low capacitor", () => {
  const mwd = { moduleID: 41, kind: KIND.MICROWARPDRIVE };
  const ab = { moduleID: 42, kind: KIND.AFTERBURNER };
  const far = orbit({ surfaceDistanceMeters: 60_000 });
  let plan = brain.decide(snapshot({ movement: far, modules: [{ ...ab, running: false }, { ...mwd, running: false }] }));
  assert.deepEqual(ids(plan.activate), [41]);
  // Capacitor 30 %: the running MWD goes, the AB takes over on the next tick.
  plan = brain.decide(snapshot({ movement: far, cap: { ratio: 0.3, amount: 300 }, modules: [{ ...ab, running: false }, { ...mwd, running: true }] }));
  assert.deepEqual(ids(plan.deactivate), [41]);
  assert.equal(plan.deactivate[0].defer, false);
  assert.deepEqual(plan.activate, [], "one propulsion module at a time");
  plan = brain.decide(snapshot({ movement: far, cap: { ratio: 0.3, amount: 300 }, modules: [{ ...ab, running: false }, { ...mwd, running: false }] }));
  assert.deepEqual(ids(plan.activate), [42]);
  // MWD hysteresis: running at 40 % stays, idle at 40 % does not start.
  plan = brain.decide(snapshot({ movement: far, cap: { ratio: 0.4, amount: 400 }, modules: [{ ...mwd, running: true }] }));
  assert.deepEqual(plan.deactivate, []);
  plan = brain.decide(snapshot({ movement: far, cap: { ratio: 0.4, amount: 400 }, modules: [{ ...mwd, running: false }] }));
  assert.deepEqual(plan.activate, []);
  // Capacitor 10 %: no propulsion at all.
  plan = brain.decide(snapshot({ movement: far, cap: { ratio: 0.1, amount: 100 }, modules: [{ ...ab, running: true }] }));
  assert.deepEqual(ids(plan.deactivate), [42]);
  // Arrived: off.
  plan = brain.decide(snapshot({ movement: orbit({ surfaceDistanceMeters: 21_000 }), modules: [{ ...mwd, running: true }] }));
  assert.deepEqual(ids(plan.deactivate), [41]);
});

test("decide: a starved repairer turns propulsion off first", () => {
  const plan = brain.decide(snapshot({
    layers: { shield: 1, armor: 0.4 },
    cap: { ratio: 0.6, amount: 30 },
    movement: orbit({ surfaceDistanceMeters: 60_000 }),
    modules: [
      { moduleID: 11, kind: KIND.ARMOR_REPAIR, capNeed: 80, running: false },
      { moduleID: 41, kind: KIND.MICROWARPDRIVE, running: true },
    ],
  }));
  assert.deepEqual(plan.activate, []);
  assert.deepEqual(ids(plan.deactivate), [41]);
  assert.equal(plan.deactivate[0].reason, "tank-needs-cap");
});

test("describeMovement maps the behaviour loop's context", () => {
  const entity = { position: { x: 0, y: 0, z: 0 } };
  const line = brain.describeMovement(entity, {
    behaviorProfile: { useChasePropulsion: true, chasePropulsionActivateDistanceMeters: 30_000 },
    manualOrder: { type: "attack", targetID: 5 },
    movementDirective: { movementMode: "goto", gotoPoint: { x: 3_000, y: 4_000, z: 0 }, orbitDistanceMeters: 40_000 },
    target: { itemID: 5 },
    surfaceDistanceMeters: 41_000,
  });
  assert.equal(line.allowed, true);
  assert.equal(line.blocked, false);
  assert.equal(line.mode, "goto");
  assert.equal(line.gotoDistanceMeters, 5_000);
  assert.equal(line.activateMeters, 30_000);
  const leaving = brain.describeMovement(entity, { behaviorProfile: { useChasePropulsion: true }, manualOrder: { type: "warpOff" } });
  assert.equal(leaving.blocked, true);
  assert.equal(brain.describeMovement(entity, { inWarp: true }).blocked, true);
  assert.equal(brain.describeMovement(entity, { movementDirective: { movementMode: "follow", followRangeMeters: 7_000 } }).desiredRangeMeters, 7_000);
});

// ---- the per-hull driver against a fake scene ----

const TYPES = {
  101: { kind: KIND.ARMOR_REPAIR, effectName: "armorRepair", fueled: false, capNeed: 40 },
  102: { kind: KIND.MICROWARPDRIVE, effectName: "moduleBonusMicrowarpdrive", fueled: false, capNeed: 50 },
  103: { kind: KIND.HARDENER, effectName: "modifyActiveArmorResonancePostPercent", fueled: false, capNeed: 10 },
  104: { kind: KIND.ARMOR_REPAIR, effectName: "fueledArmorRepair", fueled: true, capNeed: 90 },
  105: { kind: KIND.DAMAGE_CONTROL, effectName: "moduleBonusAssaultDamageControl", fueled: false, capNeed: 0 },
  106: { kind: KIND.SHIELD_BOOST, effectName: "shieldBoosting", fueled: false, capNeed: 30 },
  107: { kind: KIND.ARMOR_REPAIR, effectName: "armorRepair", fueled: false, capNeed: 5000 }, // more than the whole capacitor
  108: { kind: KIND.SHIELD_BOOST, effectName: "fueledShieldBoosting", fueled: true, capNeed: 90 },
};

const fit = (...typeIDs) => typeIDs.map((typeID, index) => ({ itemID: 800001 + index, typeID, locationID: 900001 }));

function fakeWorld({ settings = {} } = {}) {
  const core = { settings: { pilotBrainEnabled: true, ...settings } };
  const charges = new Map();
  const driver = brain.createPilotBrain({
    enabled: () => core.settings.pilotBrainEnabled !== false,
    fittedModules: (entity) => entity.fittedItems,
    describeFittedModule: (item) => TYPES[item.typeID] || null,
    loadedChargeQuantity: (_entity, item) => charges.get(item.itemID) || 0,
    capacitor: (entity) => ({ ratio: entity.capacitorChargeRatio, amount: entity.capacitorChargeRatio * 1000, capacity: 1000 }),
    log: { warn: () => {}, info: () => {} },
  });
  const calls = [];
  const entity = {
    itemID: 900001,
    kind: "ship",
    nativeNpc: true,
    npcDoctrineID: "test_doctrine",
    operatorKind: "test_op",
    pilotBrainHull: true,
    capacitorChargeRatio: 1,
    conditionState: { shieldCharge: 1, armorDamage: 0 },
    activeModuleEffects: new Map(),
    fittedItems: [101, 102, 103, 104].map((typeID, index) => ({ itemID: 800001 + index, typeID, locationID: 900001 })),
  };
  let refuse = null;
  const scene = {
    getEntityByID: (id) => (id === entity.itemID ? entity : null),
    activateGenericModule: (_session, item, effectName) => {
      calls.push(["activateGeneric", item.itemID, effectName]);
      if (refuse) return { success: false, errorMsg: refuse };
      entity.activeModuleEffects.set(item.itemID, { moduleID: item.itemID, deactivateAtMs: 0 });
      return { success: true };
    },
    activatePropulsionModule: (_session, item, effectName) => {
      calls.push(["activatePropulsion", item.itemID, effectName]);
      entity.activeModuleEffects.set(item.itemID, { moduleID: item.itemID, deactivateAtMs: 0 });
      return { success: true };
    },
    deactivateGenericModule: (_session, moduleID, options) => {
      calls.push(["deactivateGeneric", moduleID, options.deferUntilCycle]);
      entity.activeModuleEffects.delete(moduleID);
      return { success: true };
    },
    deactivatePropulsionModule: (_session, moduleID, options) => {
      calls.push(["deactivatePropulsion", moduleID, options.deferUntilCycle]);
      entity.activeModuleEffects.delete(moduleID);
      return { success: true };
    },
  };
  return {
    core, driver, entity, scene, calls, charges,
    refuse: (errorMsg) => { refuse = errorMsg; },
  };
}

test("driver: only governed hulls of an opted-in, externally managed kind, with the setting on", () => {
  brain.resetForTests();
  const world = fakeWorld();
  assert.equal(world.driver.isPilotBrainHull(world.entity), false, "kind not opted in");
  brain.enable("test_op");
  assert.equal(world.driver.isPilotBrainHull(world.entity), true);
  assert.equal(world.driver.ownsPropulsion(world.entity), true);
  // Stock's self lane and leaving-combat sweep skip these on a brain hull.
  assert.deepEqual([...world.driver.ownedModuleIDs(world.entity)].sort(), [800001, 800002, 800003, 800004]);
  assert.equal(world.driver.ownedModuleIDs({ ...world.entity, operatorKind: null }), null, "a stock rat runs its own");
  assert.equal(world.driver.isPilotBrainHull({ ...world.entity, npcDoctrineID: null }), false, "not a governed fit");
  assert.equal(world.driver.isPilotBrainHull({ ...world.entity, pilotBrainHull: undefined }), false, "not marked by its feature");
  assert.equal(world.driver.isPilotBrainHull({ ...world.entity, operatorKind: null }), false, "a stock rat");
  assert.equal(world.driver.isPilotBrainHull({ ...world.entity, nativeNpc: false }), false, "a player ship");
  assert.equal(fakeWorld({ settings: { pilotBrainEnabled: false } }).driver.isPilotBrainHull(world.entity), false);
  brain.disable("test_op");
  assert.equal(world.driver.isPilotBrainHull(world.entity), false);
  assert.throws(() => brain.enable(" "), /PILOT_BRAIN_KIND_REQUIRED/);
  brain.resetForTests();
});

test("driver: a tick runs the tank and propulsion through the scene, and backs off a refusal", () => {
  brain.resetForTests();
  brain.enable("test_op");
  const world = fakeWorld();
  const controller = { entityID: 900001, lastAggressedAtMs: 0 };
  const far = {
    behaviorProfile: { useChasePropulsion: true },
    movementDirective: { movementMode: "orbit", orbitDistanceMeters: 10_000 },
    target: { itemID: 5 },
    surfaceDistanceMeters: 60_000,
  };

  // Undamaged, has a target: hardener on, MWD on to close, repairers off.
  world.driver.tick(world.scene, world.entity, controller, 1_000, far);
  assert.deepEqual(world.calls, [
    ["activateGeneric", 800003, "modifyActiveArmorResonancePostPercent"],
    ["activatePropulsion", 800002, "moduleBonusMicrowarpdrive"],
  ]);

  // Armor drops to 50 %: both repairers start. The ancillary one has no charge
  // loaded and pays capacitor, which covers both.
  world.calls.length = 0;
  world.entity.conditionState = { shieldCharge: 0, armorDamage: 0.5 };
  world.driver.tick(world.scene, world.entity, controller, 2_000, far);
  assert.deepEqual(world.calls, [
    ["activateGeneric", 800001, "armorRepair"],
    ["activateGeneric", 800004, "fueledArmorRepair"],
  ]);

  // Back to full, out of range of nothing: repairers stop at their cycle end,
  // propulsion stops at once; the hardener stays while the HP loss is recent.
  world.calls.length = 0;
  world.entity.conditionState = { shieldCharge: 1, armorDamage: 0 };
  world.driver.tick(world.scene, world.entity, controller, 3_000, { ...far, target: null, surfaceDistanceMeters: null });
  assert.deepEqual(world.calls, [
    ["deactivateGeneric", 800001, true],
    ["deactivateGeneric", 800004, true],
    ["deactivatePropulsion", 800002, false],
  ]);

  // Fight over (no target, nothing lost for the fight memory): hardener off.
  world.calls.length = 0;
  world.driver.tick(world.scene, world.entity, controller, 3_000 + T.fightMemoryMs, {});
  assert.deepEqual(world.calls, [["deactivateGeneric", 800003, true]]);

  // A refused activation is retried only after the back-off.
  world.calls.length = 0;
  world.refuse("MODULE_NOT_ONLINE");
  world.entity.conditionState = { shieldCharge: 1, armorDamage: 0.5 };
  world.driver.tick(world.scene, world.entity, controller, 100_000, {});
  const refusedOnce = world.calls.filter((call) => call[0] === "activateGeneric").length;
  assert.ok(refusedOnce > 0);
  world.driver.tick(world.scene, world.entity, controller, 101_000, {});
  assert.equal(world.calls.filter((call) => call[0] === "activateGeneric").length, refusedOnce, "no retry inside the back-off");
  world.refuse(null);
  world.driver.tick(world.scene, world.entity, controller, 100_000 + T.activationRetryMs, {});
  assert.ok(world.entity.activeModuleEffects.has(800001), "retried after the back-off");
  assert.ok(brain.getStats().refused >= refusedOnce);
  brain.resetForTests();
});

test("driver: a loaded ancillary repairer still needs its capacitor (the server takes it)", () => {
  brain.resetForTests();
  brain.enable("test_op");
  // Ancillary armor repairer (need 90) with paste loaded, 10 GJ left: it does not start.
  const world = fakeWorld();
  world.entity.fittedItems = fit(104);
  world.entity.capacitorChargeRatio = 0.01; // 10 GJ
  world.entity.conditionState = { shieldCharge: 1, armorDamage: 0.5 };
  world.charges.set(800001, 8);
  world.driver.tick(world.scene, world.entity, { entityID: 900001 }, 1_000, {});
  assert.deepEqual(world.calls, [], "no cycle the capacitor cannot pay for, paste or not");
  // With 100 GJ it starts.
  world.entity.capacitorChargeRatio = 0.1;
  world.driver.tick(world.scene, world.entity, { entityID: 900001 }, 2_000, {});
  assert.deepEqual(world.calls, [["activateGeneric", 800001, "fueledArmorRepair"]]);
  // Ancillary shield booster: the same rule (the server checks capNeed for every module).
  const shieldWorld = fakeWorld();
  shieldWorld.entity.fittedItems = fit(108);
  shieldWorld.entity.capacitorChargeRatio = 0.05; // 50 GJ
  shieldWorld.entity.conditionState = { shieldCharge: 0.3, armorDamage: 0 };
  shieldWorld.charges.set(800001, 8);
  shieldWorld.driver.tick(shieldWorld.scene, shieldWorld.entity, { entityID: 900001 }, 1_000, {});
  assert.deepEqual(shieldWorld.calls, []);
  brain.resetForTests();
});

test("driver: ignores hulls it does not own and hulls already gone from the scene", () => {
  brain.resetForTests();
  const world = fakeWorld();
  world.entity.conditionState = { shieldCharge: 0, armorDamage: 0.9 };
  assert.equal(world.driver.tick(world.scene, world.entity, {}, 1_000, {}), null);
  brain.enable("test_op");
  const gone = { ...world.scene, getEntityByID: () => null };
  assert.equal(world.driver.tick(gone, world.entity, {}, 1_000, {}), null);
  assert.deepEqual(world.calls, []);
  brain.resetForTests();
});

// ---- danger-only damage control, unusable repairers, stand-down, errors ----

const far = {
  behaviorProfile: { useChasePropulsion: true },
  movementDirective: { movementMode: "orbit", orbitDistanceMeters: 10_000 },
  target: { itemID: 5 },
  surfaceDistanceMeters: 60_000,
};

test("driver: assault damage control waits for danger on the tank the fit shows", () => {
  brain.resetForTests();
  brain.enable("test_op");
  const near = { target: { itemID: 5 }, behaviorProfile: {}, surfaceDistanceMeters: 1000 };
  const armorTank = fakeWorld();
  armorTank.entity.fittedItems = fit(101, 105);
  armorTank.entity.conditionState = { shieldCharge: 0, armorDamage: 0.5, damage: 0 }; // 50 % armor, fight on
  armorTank.driver.tick(armorTank.scene, armorTank.entity, { entityID: 900001 }, 1_000, near);
  assert.deepEqual(armorTank.calls, [["activateGeneric", 800001, "armorRepair"]], "a fight alone does not fire it");
  armorTank.entity.conditionState = { shieldCharge: 0, armorDamage: 0.7, damage: 0 }; // 30 % armor
  armorTank.driver.tick(armorTank.scene, armorTank.entity, { entityID: 900001 }, 2_000, near);
  assert.deepEqual(armorTank.calls.slice(1), [["activateGeneric", 800002, "moduleBonusAssaultDamageControl"]]);

  const shieldTank = fakeWorld();
  shieldTank.entity.fittedItems = fit(106, 105);
  shieldTank.entity.conditionState = { shieldCharge: 0.3, armorDamage: 0.9, damage: 0 }; // armor gone, shield 30 %
  shieldTank.driver.tick(shieldTank.scene, shieldTank.entity, { entityID: 900001 }, 1_000, near);
  assert.deepEqual(shieldTank.calls, [["activateGeneric", 800001, "shieldBoosting"]], "armor is not this hull's tank");
  shieldTank.entity.conditionState = { shieldCharge: 0.2, armorDamage: 0.9, damage: 0 };
  shieldTank.driver.tick(shieldTank.scene, shieldTank.entity, { entityID: 900001 }, 2_000, near);
  assert.ok(shieldTank.calls.some((call) => call[1] === 800002));

  const structure = fakeWorld();
  structure.entity.fittedItems = fit(101, 105);
  structure.entity.conditionState = { shieldCharge: 0, armorDamage: 0, damage: 0.15 };
  structure.driver.tick(structure.scene, structure.entity, { entityID: 900001 }, 1_000, near);
  assert.deepEqual(structure.calls, [["activateGeneric", 800002, "moduleBonusAssaultDamageControl"]]);
  brain.resetForTests();
});

test("driver: a repairer needing more than the whole capacitor is set aside, logged once, and does not starve propulsion", () => {
  brain.resetForTests();
  brain.enable("test_op");
  const world = fakeWorld();
  const warnings = [];
  world.driver = brain.createPilotBrain({
    enabled: () => world.core.settings.pilotBrainEnabled !== false,
    fittedModules: (entity) => entity.fittedItems,
    describeFittedModule: (item) => TYPES[item.typeID] || null,
    loadedChargeQuantity: () => 0,
    capacitor: (entity) => ({ ratio: entity.capacitorChargeRatio, amount: entity.capacitorChargeRatio * 1000, capacity: 1000 }),
    log: { warn: (line) => warnings.push(line), info: () => {} },
  });
  world.entity.fittedItems = fit(107, 102);
  world.entity.conditionState = { shieldCharge: 1, armorDamage: 0.6 };
  const controller = { entityID: 900001 };
  const plan = world.driver.tick(world.scene, world.entity, controller, 1_000, far);
  assert.deepEqual(plan.activate.map((step) => step.kind), [KIND.MICROWARPDRIVE], "propulsion is not held off for it");
  world.driver.tick(world.scene, world.entity, controller, 2_000, far);
  world.driver.tick(world.scene, world.entity, controller, 3_000, far);
  assert.equal(warnings.length, 1, "logged once");
  assert.match(warnings[0], /whole capacitor/);
  assert.equal(world.calls.filter((call) => call[1] === 800001).length, 0, "never started");
  // A repairer that does fit the pool, but not what is left in it, still holds propulsion off.
  const tight = fakeWorld();
  tight.entity.fittedItems = fit(101, 102);
  tight.entity.capacitorChargeRatio = 0.03; // 30 GJ against a 40 GJ cycle
  tight.entity.conditionState = { shieldCharge: 1, armorDamage: 0.6 };
  const starved = tight.driver.tick(tight.scene, tight.entity, { entityID: 900001 }, 1_000, far);
  assert.deepEqual(starved.activate, []);
  brain.resetForTests();
});

test("stand down: propulsion at once and the other modules at cycle end, for a paused hull", () => {
  brain.resetForTests();
  brain.enable("test_op");
  const world = fakeWorld();
  world.entity.fittedItems = fit(101, 102, 103);
  world.entity.conditionState = { shieldCharge: 1, armorDamage: 0.5 };
  world.driver.tick(world.scene, world.entity, { entityID: 900001 }, 1_000, { ...far, pseudoSession: { _space: { shipID: 900001 } } });
  assert.equal(world.entity.activeModuleEffects.size, 3, "repairer, MWD and hardener running");
  world.calls.length = 0;
  assert.equal(world.driver.standDown(900001, "controller-paused"), true);
  assert.deepEqual(world.calls.sort((a, b) => a[1] - b[1]), [
    ["deactivateGeneric", 800001, true],
    ["deactivatePropulsion", 800002, false],
    ["deactivateGeneric", 800003, true],
  ]);
  assert.equal(world.entity.activeModuleEffects.size, 0);
  assert.equal(world.driver.standDown(900001), false, "nothing left to stand down");
  assert.equal(world.driver.standDown(123), false, "a hull the brain never touched");
  assert.equal(brain.getStats().deactivations, 3);
  brain.resetForTests();
});

test("stand down: a module already stopping is not stopped again", () => {
  brain.resetForTests();
  brain.enable("test_op");
  const world = fakeWorld();
  world.entity.fittedItems = fit(101);
  world.entity.conditionState = { shieldCharge: 1, armorDamage: 0.5 };
  world.driver.tick(world.scene, world.entity, { entityID: 900001 }, 1_000, {});
  world.entity.activeModuleEffects.get(800001).deactivateAtMs = 5_000;
  world.calls.length = 0;
  world.driver.standDown(900001);
  assert.deepEqual(world.calls, []);
  brain.resetForTests();
});

test("stand down: core.pilotBrain.disable(kind) stops the modules of that kind's hulls only", () => {
  brain.resetForTests();
  brain.enable("test_op");
  brain.enable("other_op");
  const world = fakeWorld();
  const other = fakeWorld();
  other.entity.itemID = 900002;
  other.entity.operatorKind = "other_op";
  other.scene.getEntityByID = (id) => (id === 900002 ? other.entity : null);
  for (const w of [world, other]) {
    w.entity.fittedItems = fit(101, 102);
    w.entity.conditionState = { shieldCharge: 1, armorDamage: 0.5 };
    w.driver.tick(w.scene, w.entity, { entityID: w.entity.itemID }, 1_000, far);
    assert.equal(w.entity.activeModuleEffects.size, 2);
    w.calls.length = 0;
  }
  brain.disable("test_op");
  assert.equal(world.entity.activeModuleEffects.size, 0, "disabled kind: stood down");
  assert.equal(world.calls.length, 2);
  assert.equal(other.entity.activeModuleEffects.size, 2, "another kind keeps its modules");
  brain.resetForTests();
});

test("stand down: a hull that left the brain's care (setting off) is stood down by the loop", () => {
  brain.resetForTests();
  brain.enable("test_op");
  const world = fakeWorld();
  world.entity.fittedItems = fit(101);
  world.entity.conditionState = { shieldCharge: 1, armorDamage: 0.5 };
  world.driver.tick(world.scene, world.entity, { entityID: 900001 }, 1_000, {});
  assert.equal(world.entity.activeModuleEffects.size, 1);
  world.core.settings.pilotBrainEnabled = false;
  assert.equal(world.driver.isPilotBrainHull(world.entity), false);
  assert.equal(world.driver.tick(world.scene, world.entity, { entityID: 900001 }, 2_000, {}), null, "no longer ticked");
  assert.equal(world.driver.standDown(900001, "not-governed"), true);
  assert.equal(world.entity.activeModuleEffects.size, 0);
  brain.resetForTests();
});

test("errors: counted every time, logged once per hull and error text", () => {
  brain.resetForTests();
  assert.equal(brain.noteError(77, new Error("boom")), true);
  assert.equal(brain.noteError(77, new Error("boom")), false);
  assert.equal(brain.noteError(77, new Error("other")), true, "a new text logs again");
  assert.equal(brain.noteError(78, new Error("boom")), true, "another hull logs again");
  assert.equal(brain.getStats().errors, 4);
  brain.resetForTests();
});
