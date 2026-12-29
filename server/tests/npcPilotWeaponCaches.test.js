"use strict";

// Port 261115.2, review finding F4. Stock 261115.2 added two caches for native
// NPC weapons: the weapon snapshot cache (weaponSnapshot.js) and the range
// cache behind estimateNpcWeaponEffectiveRange (npcEquipment.js). Both skipped
// every NPC with a skill map, and every governed LU pilot carries one
// (nativeNpcService buildPilotSkillMap). Since the same release moved weapon
// maths onto the Dogma graph and dropped the old per-skill caches, each LU pilot
// built a full graph per weapon per shot and per think.
//
// A native NPC with characterID 0 now uses both caches with its skill map:
// - the snapshot key serialises the skill map, so a second identical snapshot
//   is a hit and a different skill map is a miss with its own answer;
// - the range check reads the entity's skill map too (#505: it must answer with
//   the same skills the shots use, nativeNpcService buildPilotSkillMap), and the
//   map is part of the range cache key, so the same map is a hit and a replaced
//   one is a miss with its own answer.
//
// Work counts, not wall time. Real modules and real dogma, no world.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const npcEquipment = require(path.join(repoRoot, "server/src/space/npc/npcEquipment"));
const weaponSnapshot = require(path.join(repoRoot, "server/src/space/runtime/weaponSnapshot"));
const engagementRange = require(path.join(repoRoot, "server/src/space/npc/npcEngagementRange"));
const liveFittingState = require(path.join(repoRoot, "server/src/services/fitting/liveFittingState"));
const { buildSkillMap } = require(path.join(repoRoot, "server/src/space/npc/governance/fittedShipProfile"));
const { resolveItemByName } = require(
  path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"),
);

if (!reference.available) {
  test("npc pilot weapon caches need the item registry", { skip: reference.reason }, () => {});
} else {
  runCases();
}

function runCases() {
  function typeIDForName(name) {
    const resolved = resolveItemByName(name);
    const typeID = Number(resolved && resolved.match && resolved.match.typeID) || 0;
    assert.ok(typeID > 0, `${name} is not in this build's item registry`);
    return typeID;
  }

  const HULL_ID = 9_620_001;
  const SHIP_TYPE_ID = typeIDForName("Rokh");
  const RAIL = { itemID: 9_620_101, typeID: typeIDForName("250mm Railgun I"), flagID: 27 };

  function pilotSkills(gunneryLevel) {
    return buildSkillMap([
      { typeID: typeIDForName("Gunnery"), level: gunneryLevel },
      { typeID: typeIDForName("Small Hybrid Turret"), level: 3 },
      { typeID: typeIDForName("Medium Hybrid Turret"), level: 3 },
    ]);
  }

  // A governed LU pilot as nativeNpcService builds it: a native NPC hull with
  // no pilot character and its own skill map.
  function makePilot(skillMap) {
    return {
      itemID: HULL_ID,
      kind: "ship",
      nativeNpc: true,
      typeID: SHIP_TYPE_ID,
      fittedItems: [{ ...RAIL, locationID: HULL_ID, online: true }],
      activeModuleEffects: new Map(),
      skillMap,
    };
  }

  function snapshotFor(entity) {
    return weaponSnapshot.buildWeaponSnapshotForEntity(entity, entity.fittedItems[0], null, {
      shipItem: { itemID: HULL_ID, typeID: SHIP_TYPE_ID },
      directModuleModifierEntries: [],
      directChargeModifierEntries: [],
      fittedItems: entity.fittedItems,
      skillMap: entity.skillMap,
      activeModuleContexts: [],
      additionalLocationModifierSources: [],
      hiddenModifierItems: [],
    });
  }

  function delta(before, after) {
    return Object.fromEntries(Object.keys(after).map((key) => [key, after[key] - before[key]]));
  }

  test("F4: a governed pilot's second weapon snapshot is a cache hit; another skill map misses", () => {
    const pilot = makePilot(pilotSkills(5));
    const start = weaponSnapshot.getWeaponSnapshotCacheStats();
    const first = snapshotFor(pilot);
    const second = snapshotFor(pilot);
    const afterSame = weaponSnapshot.getWeaponSnapshotCacheStats();
    assert.ok(first, "the rail has to produce a snapshot at all");
    assert.deepEqual(delta(start, afterSame), { hits: 1, misses: 1, bypass: 0, uncacheable: 0 });
    assert.deepEqual(second, first, "a hit hands back the same answer");

    // Same hull and gun, a weaker gunner: the key differs, so it is built again.
    pilot.skillMap = pilotSkills(1);
    const weaker = snapshotFor(pilot);
    const afterOther = weaponSnapshot.getWeaponSnapshotCacheStats();
    assert.deepEqual(delta(afterSame, afterOther), { hits: 0, misses: 1, bypass: 0, uncacheable: 0 });
    assert.ok(
      weaker.durationMs > first.durationMs,
      `Gunnery I fires slower than Gunnery V (${weaker.durationMs} vs ${first.durationMs} ms)`,
    );
  });

  test("Issue 24: a sibling weapon's cycle bookkeeping does not miss the snapshot cache", () => {
    const pilot = makePilot(pilotSkills(5));
    const rail = pilot.fittedItems[0];
    const sibling = { ...rail, itemID: RAIL.itemID + 1, flagID: 28 };
    pilot.fittedItems = [rail, sibling];
    const effectIDs = liveFittingState.getTypeDogmaEffects(RAIL.typeID);
    const effectID = Number([...effectIDs][0]) || 0;
    assert.ok(effectID > 0, "the rail type has a dogma effect");
    const siblingEffectState = {
      moduleID: sibling.itemID,
      moduleFlagID: 28,
      effectID,
      isOverload: false,
      overloadAppliedToAttrs: false,
      nextCycleAtMs: 1_000,
      startedAtMs: 0,
      durationMs: 3_000,
      remainingCycles: 0,
    };
    const contexts = [{
      effectState: siblingEffectState,
      effectRecord: liveFittingState.getEffectTypeRecord(effectID),
      moduleItem: sibling,
      chargeItem: null,
    }];
    const forContext = () => weaponSnapshot.buildWeaponSnapshotForEntity(pilot, rail, null, {
      shipItem: { itemID: HULL_ID, typeID: SHIP_TYPE_ID },
      directModuleModifierEntries: [],
      directChargeModifierEntries: [],
      fittedItems: pilot.fittedItems,
      skillMap: pilot.skillMap,
      activeModuleContexts: contexts,
      additionalLocationModifierSources: [],
      hiddenModifierItems: [],
    });

    const start = weaponSnapshot.getWeaponSnapshotCacheStats();
    const first = forContext();
    // The next tick: the sibling weapon's own boundary moved its bookkeeping.
    siblingEffectState.nextCycleAtMs += 3_000;
    siblingEffectState.startedAtMs += 3_000;
    siblingEffectState.durationMs += 5;
    siblingEffectState.remainingCycles += 1;
    const second = forContext();
    const after = weaponSnapshot.getWeaponSnapshotCacheStats();
    assert.ok(first, "the rail has to produce a snapshot at all");
    assert.deepEqual(
      delta(start, after),
      { hits: 1, misses: 1, bypass: 0, uncacheable: 0 },
      "cycle bookkeeping is not a snapshot input and must not change the key",
    );
    assert.deepEqual(second, first, "a hit hands back the same answer");

    // A real input change still misses: the sibling changing to overload starts
    // its overload effects on the graph.
    siblingEffectState.isOverload = true;
    const third = forContext();
    const afterReal = weaponSnapshot.getWeaponSnapshotCacheStats();
    assert.deepEqual(delta(after, afterReal), { hits: 0, misses: 1, bypass: 0, uncacheable: 0 });
    assert.ok(third);
  });

  test("Issue 24: a sibling weapon's charge stack drop does not miss the snapshot cache", () => {
    const pilot = makePilot(pilotSkills(5));
    const rail = pilot.fittedItems[0];
    const sibling = { ...rail, itemID: RAIL.itemID + 1, flagID: 28 };
    const ammoTypeID = typeIDForName("Antimatter Charge M");
    const shooterCharge = { itemID: RAIL.itemID + 2, typeID: ammoTypeID, flagID: 27, stacksize: 40 };
    const siblingCharge = {
      itemID: RAIL.itemID + 3,
      typeID: ammoTypeID,
      flagID: 28,
      stacksize: 40,
      quantity: 40,
    };
    pilot.fittedItems = [rail, sibling];
    const effectIDs = liveFittingState.getTypeDogmaEffects(RAIL.typeID);
    const effectID = Number([...effectIDs][0]) || 0;
    assert.ok(effectID > 0, "the rail type has a dogma effect");
    const contexts = [{
      effectState: {
        moduleID: sibling.itemID,
        moduleFlagID: 28,
        effectID,
        isOverload: false,
        overloadAppliedToAttrs: false,
        nextCycleAtMs: 1_000,
        startedAtMs: 0,
        durationMs: 3_000,
        remainingCycles: 0,
        targetID: 0,
      },
      effectRecord: liveFittingState.getEffectTypeRecord(effectID),
      moduleItem: sibling,
      chargeItem: siblingCharge,
    }];
    const forContext = () => weaponSnapshot.buildWeaponSnapshotForEntity(pilot, rail, shooterCharge, {
      shipItem: { itemID: HULL_ID, typeID: SHIP_TYPE_ID },
      directModuleModifierEntries: [],
      directChargeModifierEntries: [],
      fittedItems: pilot.fittedItems,
      skillMap: pilot.skillMap,
      activeModuleContexts: contexts,
      additionalLocationModifierSources: [],
      hiddenModifierItems: [],
    });

    const start = weaponSnapshot.getWeaponSnapshotCacheStats();
    const first = forContext();
    // The sibling fired: its own loaded charge lost one round. The builder reads
    // the charge's type and attributes, never its stack.
    siblingCharge.stacksize -= 1;
    siblingCharge.quantity -= 1;
    assert.equal(siblingCharge.stacksize, 39, "the sibling really did spend a round");
    const second = forContext();
    const after = weaponSnapshot.getWeaponSnapshotCacheStats();
    assert.ok(first, "the rail has to produce a snapshot at all");
    assert.deepEqual(
      delta(start, after),
      { hits: 1, misses: 1, bypass: 0, uncacheable: 0 },
      "a sibling's charge stack is not a snapshot input and must not change the key",
    );
    assert.deepEqual(second, first, "a hit hands back the same answer");
  });

  // Issue 24, fix2: the snapshot key is every builder option serialized, with a
  // hand-picked view of the running modules (effectID, isOverload,
  // overloadAppliedToAttrs) and of the charges (no stack). Each picked field is
  // now a load-bearing line: dropping one from the key leaves every row above
  // green while fights read a stale snapshot. This row is generic over the key
  // builder: every keyed input is flipped and must MISS and hand back the fresh
  // answer; every deliberately dropped field is flipped and must HIT and hand
  // back the fresh answer. A new hand-picked field without a flip here, or a
  // dropped field that starts being read, turns this row red instead of waiting
  // for a live fight.
  test("Issue 24: every keyed snapshot input misses and equals fresh; every dropped one hits and equals fresh", () => {
    const TC_TYPE_ID = typeIDForName("Tracking Computer II");
    const trackingEnhancerTypeID = typeIDForName("Tracking Enhancer II");
    const altRailTypeID = typeIDForName("250mm Prototype Gauss Gun");
    const altChargeTypeID = typeIDForName("Thorium Charge M");
    const altShipTypeID = typeIDForName("Abaddon");
    const ammoTypeID = typeIDForName("Antimatter Charge M");
    const railEffectID = Number([...liveFittingState.getTypeDogmaEffects(RAIL.typeID)][0]) || 0;
    const railEffectRecord = liveFittingState.getEffectTypeRecord(railEffectID);
    assert.ok(railEffectID > 0 && railEffectRecord, "the rail type has a dogma effect");
    const tcRecords = [...liveFittingState.getTypeDogmaEffects(TC_TYPE_ID)]
      .map((id) => liveFittingState.getEffectTypeRecord(Number(id)))
      .filter(Boolean);
    const effectCategory = (record) => Number(record.effectCategoryID ?? record.effectCategory);
    const tcActiveRecord = tcRecords.find((record) => effectCategory(record) === 1);
    const tcOverloadRecord = tcRecords.find((record) => effectCategory(record) === 5);
    assert.ok(tcActiveRecord && tcOverloadRecord, "the Tracking Computer runs and overloads");

    // The live shape of an effectState as moduleCycleBoundarySnapshot writes it.
    // isOverload/overloadAppliedToAttrs/effectID are the only fields the key
    // view keeps; every other field below is cycle bookkeeping.
    const liveEffectState = () => ({
      moduleID: 9_620_201,
      moduleFlagID: 19,
      effectID: tcActiveRecord.effectID,
      isGeneric: true,
      isOverload: false,
      overloadAppliedToAttrs: false,
      nextCycleAtMs: 1_000,
      startedAtMs: 0,
      durationMs: 5_000,
      remainingCycles: 0,
      targetID: 0,
    });
    const keyedEffectStateFields = new Set(["effectID", "isOverload", "overloadAppliedToAttrs"]);
    for (const field of keyedEffectStateFields) {
      assert.ok(Object.hasOwn(liveEffectState(), field), `a live effectState carries ${field}`);
    }

    // A governed LU pilot firing one rail, with a second rail (and its loaded
    // charge) and a running Tracking Computer as the sibling contexts.
    function makeKeyWorld() {
      const rail = { itemID: 9_620_101, typeID: RAIL.typeID, flagID: 27, locationID: HULL_ID, online: true };
      const sibling = { itemID: 9_620_102, typeID: RAIL.typeID, flagID: 28, locationID: HULL_ID, online: true };
      const tc = { itemID: 9_620_201, typeID: TC_TYPE_ID, flagID: 19, locationID: HULL_ID, online: true };
      const charge = { itemID: 9_620_301, typeID: ammoTypeID, flagID: 27, stacksize: 40, quantity: 40 };
      const siblingCharge = {
        itemID: 9_620_302, typeID: ammoTypeID, flagID: 28, stacksize: 40, quantity: 40,
      };
      const siblingState = { ...liveEffectState(), moduleID: sibling.itemID, moduleFlagID: 28, effectID: railEffectID };
      const tcActiveState = { ...liveEffectState(), moduleID: tc.itemID, moduleFlagID: 19 };
      const tcOverloadState = {
        moduleID: tc.itemID, moduleFlagID: 19, effectID: tcOverloadRecord.effectID, isOverload: true,
      };
      const contexts = [
        { effectState: siblingState, effectRecord: railEffectRecord, moduleItem: sibling, chargeItem: siblingCharge },
        { effectState: tcActiveState, effectRecord: tcActiveRecord, moduleItem: tc, chargeItem: null },
        { effectState: tcOverloadState, effectRecord: tcOverloadRecord, moduleItem: tc, chargeItem: null },
      ];
      const pilot = {
        itemID: HULL_ID,
        kind: "ship",
        nativeNpc: true,
        typeID: SHIP_TYPE_ID,
        fittedItems: [rail, sibling, tc],
        activeModuleEffects: new Map(),
        skillMap: pilotSkills(5),
      };
      const options = {
        shipItem: { itemID: HULL_ID, typeID: SHIP_TYPE_ID },
        moduleItem: rail,
        chargeItem: charge,
        directModuleModifierEntries: [],
        directChargeModifierEntries: [],
        fittedItems: pilot.fittedItems,
        skillMap: pilot.skillMap,
        activeModuleContexts: contexts,
        additionalLocationModifierSources: [],
        hiddenModifierItems: [],
      };
      return {
        pilot, options, contexts, rail, sibling, charge, siblingCharge,
        siblingState, tcActiveState, tcOverloadState,
      };
    }
    function buildKeyWorld(world) {
      return weaponSnapshot.buildWeaponSnapshotForEntity(
        world.pilot,
        world.options.moduleItem,
        world.options.chargeItem,
        world.options,
      );
    }
    const freshKeyWorld = (world) => weaponSnapshot.withoutWeaponSnapshotCacheForTests(
      () => buildKeyWorld(world),
    );

    const cases = [];
    const keyed = (label, mutate) => cases.push({ label, mutate, hits: 0, misses: 1 });
    const dropped = (label, mutate) => cases.push({ label, mutate, hits: 1, misses: 0 });

    // The top-level options, serialized whole (shipItem without its own
    // conditionState; the charges without their stack).
    keyed("shipItem.typeID", (w) => { w.options.shipItem.typeID = altShipTypeID; });
    keyed("shipItem.itemID", (w) => { w.options.shipItem.itemID += 1; });
    keyed("moduleItem.typeID", (w) => { w.options.moduleItem = { ...w.rail, typeID: altRailTypeID }; });
    keyed("fittedItems (a tracking enhancer joins the fit)", (w) => {
      w.options.fittedItems.push({
        itemID: 9_620_401, typeID: trackingEnhancerTypeID, flagID: 11, locationID: HULL_ID, online: true,
      });
    });
    keyed("skillMap (Gunnery V -> I)", (w) => { w.options.skillMap = pilotSkills(1); });
    keyed("additionalLocationModifierSources", (w) => {
      w.options.additionalLocationModifierSources = [{
        sourceKind: "test", stackingPenalized: false, sourceAttributes: { 54: 2 }, sourceEffects: [],
      }];
    });
    keyed("hiddenModifierItems", (w) => {
      w.options.hiddenModifierItems = [{
        itemID: 9_620_402, typeID: trackingEnhancerTypeID, locationID: HULL_ID, online: true,
      }];
    });
    keyed("directModuleModifierEntries", (w) => {
      w.options.directModuleModifierEntries = [{ modifiedAttributeID: 54, operation: 4, value: 2 }];
    });
    keyed("directChargeModifierEntries", (w) => {
      w.options.directChargeModifierEntries = [{ modifiedAttributeID: 114, operation: 2, value: 10 }];
    });
    // The charge items: every field but the stack is keyed, the stack is not.
    keyed("own charge typeID", (w) => { w.charge.typeID = altChargeTypeID; });
    keyed("own charge itemID", (w) => { w.charge.itemID += 1; });
    keyed("own charge flagID", (w) => { w.charge.flagID += 1; });
    keyed("sibling charge typeID", (w) => { w.siblingCharge.typeID = altChargeTypeID; });
    keyed("sibling charge itemID", (w) => { w.siblingCharge.itemID += 1; });
    keyed("sibling charge flagID", (w) => { w.siblingCharge.flagID += 1; });
    dropped("own charge stacksize", (w) => { w.charge.stacksize -= 1; });
    dropped("own charge quantity", (w) => { w.charge.quantity -= 1; });
    dropped("sibling charge stacksize", (w) => { w.siblingCharge.stacksize -= 1; });
    dropped("sibling charge quantity", (w) => { w.siblingCharge.quantity -= 1; });
    // The context key view: effectID, isOverload, overloadAppliedToAttrs, the
    // context's other fields, and the sibling charge item are keyed.
    keyed("sibling effectState.effectID", (w) => { w.siblingState.effectID += 1; });
    keyed("effectState.isOverload", (w) => { w.tcActiveState.isOverload = true; });
    keyed("effectState.overloadAppliedToAttrs", (w) => { w.tcActiveState.overloadAppliedToAttrs = true; });
    keyed("context.effectRecord", (w) => { w.contexts[1].effectRecord = tcOverloadRecord; });
    keyed("context.moduleItem", (w) => {
      w.contexts[0].moduleItem = { ...w.sibling, itemID: w.sibling.itemID + 1_000 };
    });
    // Every other live effectState field is deliberately dropped bookkeeping.
    // Enumerated from the live shape, so a new bookkeeping field is covered
    // without a new row; if the key builder starts keying one, its hit
    // expectation turns this row red.
    const flipValue = (value) => {
      if (typeof value === "number") return value + 1_000;
      if (typeof value === "boolean") return !value;
      if (typeof value === "string") return `${value}?`;
      return undefined;
    };
    for (const field of Object.keys(liveEffectState())) {
      if (keyedEffectStateFields.has(field)) continue;
      dropped(`effectState.${field}`, (w) => { w.tcActiveState[field] = flipValue(w.tcActiveState[field]); });
    }
    dropped("shipItem.conditionState", (w) => { w.options.shipItem.conditionState = 0.5; });

    for (const { label, mutate, hits, misses } of cases) {
      const world = makeKeyWorld();
      const start = weaponSnapshot.getWeaponSnapshotCacheStats();
      const first = buildKeyWorld(world);
      const afterFirst = weaponSnapshot.getWeaponSnapshotCacheStats();
      assert.ok(first, `${label}: the rail has to produce a snapshot at all`);
      assert.deepEqual(
        delta(start, afterFirst),
        { hits: 0, misses: 1, bypass: 0, uncacheable: 0 },
        `${label}: the first build is a miss`,
      );
      assert.deepEqual(first, freshKeyWorld(world), `${label}: the first build equals a fresh build`);

      mutate(world);
      const beforeSecond = weaponSnapshot.getWeaponSnapshotCacheStats();
      const second = buildKeyWorld(world);
      const afterSecond = weaponSnapshot.getWeaponSnapshotCacheStats();
      const seen = delta(beforeSecond, afterSecond);
      assert.equal(seen.hits, hits, `${label}: expected ${hits} hit(s), saw ${seen.hits}`);
      assert.equal(seen.misses, misses, `${label}: expected ${misses} miss(es), saw ${seen.misses}`);
      assert.deepEqual(second, freshKeyWorld(world), `${label}: the cache answer must equal a fresh build`);
    }

    // characterID is serialized but the cache only exists for characterID 0
    // (isWeaponSnapshotCacheEligible): a pilot character must bypass, never hit.
    const pilotWorld = makeKeyWorld();
    pilotWorld.pilot.characterID = 90_000_001;
    const bypassStart = weaponSnapshot.getWeaponSnapshotCacheStats();
    const built = buildKeyWorld(pilotWorld);
    const bypassEnd = weaponSnapshot.getWeaponSnapshotCacheStats();
    assert.deepEqual(
      delta(bypassStart, bypassEnd),
      { hits: 0, misses: 0, bypass: 1, uncacheable: 0 },
      "a pilot character bypasses the snapshot cache",
    );
    assert.deepEqual(built, freshKeyWorld(pilotWorld), "a bypassed build equals a fresh build");
  });

  test("F4: a governed pilot's second range check is a cache hit, not a bypass", () => {
    const pilot = makePilot(pilotSkills(5));
    const moduleItem = pilot.fittedItems[0];
    const start = npcEquipment.getNpcWeaponRangeCacheStats();
    const first = npcEquipment.estimateNpcWeaponEffectiveRange(pilot, moduleItem);
    const second = npcEquipment.estimateNpcWeaponEffectiveRange(pilot, moduleItem);
    const after = npcEquipment.getNpcWeaponRangeCacheStats();
    assert.ok(first > 0, "the rail has to answer a range");
    assert.equal(second, first);
    assert.deepEqual(delta(start, after), { hits: 1, misses: 1, bypass: 0 });
  });

  test("#505: the range check reads the pilot's skill map, and the map is part of its cache key", () => {
    const skillTypeID = typeIDForName("Sharpshooter");
    const skills = (level) => buildSkillMap([{ typeID: skillTypeID, level }]);
    const unskilled = makePilot(new Map());
    const skilled = makePilot(skills(5));
    const plainRange = npcEquipment.estimateNpcWeaponEffectiveRange(unskilled, unskilled.fittedItems[0]);
    const skilledRange = npcEquipment.estimateNpcWeaponEffectiveRange(skilled, skilled.fittedItems[0]);
    assert.ok(skilledRange > plainRange,
      `Sharpshooter V extends the range estimate the shots use (${skilledRange} vs ${plainRange} m)`);
    const before = npcEquipment.getNpcWeaponRangeCacheStats();
    assert.equal(npcEquipment.estimateNpcWeaponEffectiveRange(skilled, skilled.fittedItems[0]), skilledRange);
    const after = npcEquipment.getNpcWeaponRangeCacheStats();
    assert.equal(after.hits - before.hits, 1, "the same skills are a cache hit, not a bypass");
    skilled.skillMap = skills(0);
    assert.ok(npcEquipment.estimateNpcWeaponEffectiveRange(skilled, skilled.fittedItems[0]) < skilledRange,
      "a replaced skill map is a miss with its own answer");
  });

  // PR #739 (V0nCleef): the engagement band cached on the hull must follow training on the same fit.
  // Stock 261223.2 caches weapon results per skill map (liveFittingState.js getSkillLevelDigest) and
  // relies on a changed pilot getting a NEW map, which is what LU gives it (memberFlightSkills.js).
  test("the cached engagement band follows trained range on the same fit", () => {
    const SHARPSHOOTER = typeIDForName("Sharpshooter");
    const sharp = (level) => buildSkillMap([{ typeID: SHARPSHOOTER, level }]).get(SHARPSHOOTER);
    const skills = pilotSkills(5);
    skills.set(SHARPSHOOTER, sharp(1));
    const pilot = makePilot(skills);
    const band = engagementRange.resolveNpcEngagementRange(pilot);
    assert.equal(engagementRange.resolveNpcEngagementRange(pilot), band, "unchanged skills stay cached");
    pilot.skillMap = new Map(skills).set(SHARPSHOOTER, sharp(5));

    const trainedBand = engagementRange.resolveNpcEngagementRange(pilot);
    const trainedShot = snapshotFor(pilot);
    assert.ok(trainedBand.weaponOptimalMeters > band.weaponOptimalMeters);
    assert.equal(trainedBand.weaponOptimalMeters, trainedShot.optimalRange + 0.5 * trainedShot.falloff);
    assert.equal(engagementRange.resolveNpcEngagementRange(pilot), trainedBand, "and is cached again");
  });

  test("F4: an NPC with a pilot character still builds afresh", () => {
    const pilot = { ...makePilot(pilotSkills(5)), characterID: 90_000_001 };
    const start = npcEquipment.getNpcWeaponRangeCacheStats();
    npcEquipment.estimateNpcWeaponEffectiveRange(pilot, pilot.fittedItems[0]);
    const after = npcEquipment.getNpcWeaponRangeCacheStats();
    assert.equal(after.bypass - start.bypass, 1);
  });
}
