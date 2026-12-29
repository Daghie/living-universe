"use strict";

// The dogma reads that activateGenericModule pays for, and the two shortcuts
// taken to make them cheap.
//
// Attribute maps are plain objects keyed by numeric attribute ID, which V8
// stores in dictionary-mode elements, so copying one costs ~15 us however it is
// written. Two callers were paying that for nothing: getModuleChargeGroupIDs
// built a module's whole effective map to read five attributes off it, and
// collectShipLocationModifierSourceAttributes copied its memo on every hit.
// Both shortcuts are only safe while the answers stay identical, which is what
// this file checks.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const {
  buildEffectiveFittedModuleAttributeMap,
  buildEffectiveItemAttributeMap,
  cloneAttributeMap,
  getAttributeIDByNames,
  getRequiredSkillRequirements,
  getTypeAttributeMap,
  readEffectiveItemAttributes,
} = require(path.join(
  repoRoot,
  "server/src/services/fitting/liveFittingState.js",
));
const {
  getModuleChargeGroupIDs,
} = require(path.join(repoRoot, "server/src/space/combat/weaponDogma.js"));
const {
  resolveItemByTypeID,
} = require(path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry.js"));

// A cross-section: a battleship hull, a cruise launcher, a turret, a shield
// hardener, a rig and a charge. Between them they cover the attribute shapes
// the pricing path meets.
const SAMPLE_TYPE_IDS = Object.freeze([
  638,    // Raven
  2404,   // Cruise Missile Launcher I
  2969,   // 425mm Prototype Gauss Gun
  2281,   // Adaptive Invulnerability Field I
  31055,  // Small Anti-EM Screen Reinforcer I
  206,    // Cruise Missile: Paradise
]);

test("readEffectiveItemAttributes agrees with the map it replaces", { skip }, () => {
  let compared = 0;
  for (const typeID of SAMPLE_TYPE_IDS) {
    const map = buildEffectiveItemAttributeMap(typeID);
    const attributeIDs = Object.keys(map).map(Number);
    assert.ok(
      attributeIDs.length > 0,
      `type ${typeID} has no attributes; the sample is wrong, not the code`,
    );
    for (const attributeID of attributeIDs) {
      assert.equal(
        readEffectiveItemAttributes(typeID, [attributeID])[0],
        map[attributeID],
        `type ${typeID} attribute ${attributeID}`,
      );
      compared += 1;
    }
    // And for an item object, not only a bare type ID.
    const item = { typeID, itemID: 1000 + typeID, flag: 27, flagID: 27 };
    const itemMap = buildEffectiveItemAttributeMap(item);
    for (const attributeID of Object.keys(itemMap).map(Number)) {
      assert.equal(
        readEffectiveItemAttributes(item, [attributeID])[0],
        itemMap[attributeID],
        `item of type ${typeID} attribute ${attributeID}`,
      );
    }
  }
  assert.ok(compared > 100, `only compared ${compared} attributes`);
});

test("readEffectiveItemAttributes reports absent attributes as the map does", { skip }, () => {
  const map = buildEffectiveItemAttributeMap(638);
  // An attribute ID no type carries.
  const absentID = 999999;
  assert.equal(map[absentID], undefined);
  assert.equal(readEffectiveItemAttributes(638, [absentID])[0], undefined);
  // Non-identifiers resolve to nothing rather than throwing.
  for (const attributeID of [0, -1, null, undefined, "not-an-id"]) {
    assert.equal(readEffectiveItemAttributes(638, [attributeID])[0], undefined);
  }
  for (const item of [null, undefined, 0, ""]) {
    assert.equal(readEffectiveItemAttributes(item, [4])[0], undefined);
  }
});

// A mutaplasmid-rolled module carries its own attribute values in customInfo,
// and those have to win over the base type exactly as Object.assign made them.
test("dynamic item overrides win, as they did through the map", { skip }, () => {
  const attributeID = getAttributeIDByNames("maxVelocity");
  assert.ok(attributeID > 0, "maxVelocity must resolve");

  const baseline = readEffectiveItemAttributes(638, [attributeID])[0];
  const rolled = {
    typeID: 638,
    itemID: 4242,
    customInfo: JSON.stringify({
      dynamicItem: { sourceTypeID: 638, attributes: { [attributeID]: 12345 } },
    }),
  };
  const map = buildEffectiveItemAttributeMap(rolled);
  assert.equal(
    readEffectiveItemAttributes(rolled, [attributeID])[0],
    map[attributeID],
    "the override must read the same either way",
  );
  if (map[attributeID] !== baseline) {
    assert.equal(readEffectiveItemAttributes(rolled, [attributeID])[0], 12345);
  }
});

test("a launcher still reports the charge groups it accepts", { skip }, () => {
  const launcherChargeGroups = getModuleChargeGroupIDs(2404);
  assert.ok(
    launcherChargeGroups.size > 0,
    "a cruise launcher must accept at least one charge group",
  );

  // The answer the old implementation produced, rebuilt here from the full map
  // so the shortcut is checked against the thing it replaced rather than
  // against a number written down once.
  for (const typeID of SAMPLE_TYPE_IDS) {
    const map = buildEffectiveItemAttributeMap(typeID);
    const expected = new Set();
    for (let index = 1; index <= 5; index += 1) {
      const value = Number(map[getAttributeIDByNames(`chargeGroup${index}`)]) || 0;
      if (value > 0) {
        expected.add(Math.trunc(value));
      }
    }
    assert.deepEqual(
      [...getModuleChargeGroupIDs(typeID)].sort((a, b) => a - b),
      [...expected].sort((a, b) => a - b),
      `charge groups for type ${typeID}`,
    );
  }
});

test("getModuleChargeGroupIDs hands back a set the caller owns", { skip }, () => {
  const first = getModuleChargeGroupIDs(2404);
  const size = first.size;
  first.add(999999);
  assert.equal(
    getModuleChargeGroupIDs(2404).size,
    size,
    "mutating one answer must not reach the next",
  );
});

test("cloneAttributeMap still coerces keys and values to numbers", { skip }, () => {
  // Number("  ") is 0 and Number("x") is NaN, and both keys land where the
  // Object.fromEntries version put them.
  const cloned = cloneAttributeMap({ "4": "1300", "9": 4500, "  ": 1, x: "7" });
  assert.deepEqual(Object.keys(cloned).sort(), ["0", "4", "9", "NaN"]);
  assert.equal(cloned[4], 1300);
  assert.equal(cloned[9], 4500);
  assert.equal(cloned[0], 1);
  assert.equal(cloned.NaN, 7);
  assert.deepEqual(cloneAttributeMap(), {});
  assert.deepEqual(cloneAttributeMap(null), {});
  assert.deepEqual(cloneAttributeMap(undefined), {});
});

// cloneAttributeMap copies a frozen, already-normalized source with
// Object.assign instead of re-coercing every attribute, which is 2.2-3.3x
// faster and is only correct while the two paths cannot disagree. Frozen is
// what makes the question answerable once: the map cannot gain a key later.
// These are the sources where the paths COULD disagree, so each must be judged
// un-normalized and take the slow path despite being frozen.
test("the frozen-source fast path only fires where it is an identity", { skip }, () => {
  const cases = [
    ["a non-integer key", { "1.5": 3 }],
    ["a key that is not a number at all", { x: 7 }],
    ["a leading-zero key the loop would re-key", { "04": 7 }],
    ["a whitespace key the loop would re-key", { " 4 ": 7 }],
    ["an empty-ish key the loop folds onto 0", { "  ": 1 }],
    ["a string value", { 4: "1300" }],
    ["a non-finite value", { 4: NaN }],
    ["a boolean value", { 4: true }],
  ];

  for (const [label, source] of cases) {
    // The reference answer: what the coercing loop this replaced produces.
    const expected = {};
    for (const key of Object.keys(source)) {
      expected[Number(key)] = Number(source[key]);
    }
    assert.deepEqual(
      cloneAttributeMap(Object.freeze({ ...source })),
      expected,
      `frozen source with ${label} must clone as the coercing loop does`,
    );
  }

  // And the normal case still round-trips, from a frozen source and twice over,
  // so the remembered verdict is exercised rather than only the first walk.
  const normalized = Object.freeze({ 4: 1300, 9: 4500, 1795: 0.5 });
  assert.deepEqual(cloneAttributeMap(normalized), { 4: 1300, 9: 4500, 1795: 0.5 });
  assert.deepEqual(cloneAttributeMap(normalized), { 4: 1300, 9: 4500, 1795: 0.5 });

  // A fast-path clone is still the caller's to write, and writing it must not
  // reach the frozen source it came from.
  const cloned = cloneAttributeMap(normalized);
  cloned[4] = -1;
  assert.equal(normalized[4], 1300);
  assert.equal(cloneAttributeMap(normalized)[4], 1300);
});

test("getTypeAttributeMap keeps handing out a map the caller can write", { skip }, () => {
  const first = getTypeAttributeMap(638);
  const attributeID = Number(Object.keys(first)[0]);
  const original = first[attributeID];
  first[attributeID] = -1;
  assert.equal(
    getTypeAttributeMap(638)[attributeID],
    original,
    "the cached map must not be handed out directly",
  );
});

test("buildEffectiveItemAttributeMap keeps handing out a map the caller can write", { skip }, () => {
  const first = buildEffectiveItemAttributeMap(2404);
  const attributeID = Number(Object.keys(first)[0]);
  const original = first[attributeID];
  first[attributeID] = -1;
  assert.equal(
    buildEffectiveItemAttributeMap(2404)[attributeID],
    original,
    "callers mutate this map; it must be fresh every time",
  );
});

// The third shortcut: the skill half of a module's location modifiers is
// memoized per module type.
//
// Pricing one module walks every skill the pilot has, and a doctrine sweep
// prices the same eight guns on the same hull with the same skills over and
// over -- so that walk was 614 ms of the 5.2 s `npcDoctrineFitIntegrity` file
// before the memo and 151 ms after.
//
// It is keyed on the CALLER's skill map, which is what makes it checkable here:
// a caller handing over a fresh Map every time misses on every lookup and gets
// the full walk, so the same fit priced through one shared map and through a
// new map each time must agree attribute for attribute.
//
// The key carries five things, because the walk reads five: the module's type,
// its groupID -- read off the ITEM, not off its type -- its mutaplasmid source
// type, whether the host is a structure, and the hull's type. The case after
// this one separates the first two and the structure flag by number. The other
// two are in the key because the code reads them, `getRequiredSkillTypeIDs` the
// source type and `buildHullBonusSkillMap` the hull, and not because a sample
// here makes either move a number -- which is the honest reason for them.
const MEMO_HULL_TYPE_IDS = Object.freeze([638, 629]); // Raven, Rupture
const MEMO_MODULE_TYPE_IDS = Object.freeze([2404, 2969, 2281]);

// A pilot carrying only the skills the hull and modules REQUIRE finds nothing:
// required-skill entries are the same for every hull and every group, so the
// memo could key on the module's type alone and this file would still pass.
// The gunnery and missile support tree is what carries the location modifiers
// the key has to separate -- with these trained, swapping the hull under a
// turret moves attributes 64 and 160, and swapping its group moves 64.
const MEMO_SUPPORT_SKILL_TYPE_IDS = Object.freeze([
  3300, 3301, 3302, 3303, 3304, 3305, 3306, 3307, 3308, 3309, 3310, 3311,
  3312, 3315, 3316, 3317, 3318, 3319, 3320, 3321, 3324, 3325, 3326, 3327,
  3392, 3393, 3394, 3402, 3410, 3411, 3412, 3413, 3416, 3420, 3425, 3426,
  20209, 20210, 20211, 20312, 21071, 22578,
]);

function memoPilot() {
  const skillMap = new Map();
  const add = (skillTypeID) => skillMap.set(skillTypeID, {
    typeID: skillTypeID,
    skillLevel: 5,
    trainedSkillLevel: 5,
    effectiveSkillLevel: 5,
  });
  for (const skillTypeID of MEMO_SUPPORT_SKILL_TYPE_IDS) {
    add(skillTypeID);
  }
  for (const typeID of [...MEMO_HULL_TYPE_IDS, ...MEMO_MODULE_TYPE_IDS]) {
    for (const requirement of getRequiredSkillRequirements(typeID)) {
      add(requirement.skillTypeID);
    }
  }
  return skillMap;
}

// groupID is read off the ITEM rather than off its type, so a test item without
// one silently skips every group-filtered modifier and proves nothing.
function memoModuleItem(typeID) {
  const metadata = resolveItemByTypeID(typeID);
  assert.ok(metadata && metadata.groupID > 0, `type ${typeID} must resolve a group`);
  return { itemID: 700000 + typeID, typeID, groupID: metadata.groupID, flag: 27, flagID: 27 };
}

test("the passive-modifier memo answers what an uncached walk does", { skip }, () => {
  const shared = memoPilot();
  assert.ok(shared.size >= 4, `the sample pilot must carry real skills, got ${shared.size}`);

  let compared = 0;
  let modified = 0;
  // Twice around, so the second pass reads entries the first pass wrote.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const hullTypeID of MEMO_HULL_TYPE_IDS) {
      const ship = { itemID: 600000 + hullTypeID, typeID: hullTypeID, flag: 0 };
      for (const moduleTypeID of MEMO_MODULE_TYPE_IDS) {
        const moduleItem = memoModuleItem(moduleTypeID);
        const where = `hull ${hullTypeID} module ${moduleTypeID} pass ${pass}`;
        const memoized = buildEffectiveFittedModuleAttributeMap(
          ship, moduleItem, shared, [moduleItem], {},
        );
        const walked = buildEffectiveFittedModuleAttributeMap(
          ship, moduleItem, memoPilot(), [moduleItem], {},
        );
        assert.deepEqual(memoized, walked, where);
        compared += 1;

        // A memo that returned the module's bare attributes for everything
        // would pass the comparison above and be wrong. At least one pair has
        // to show the skills and hull actually moving a number.
        const bare = buildEffectiveItemAttributeMap(moduleItem);
        try {
          assert.deepEqual(memoized, bare);
        } catch {
          modified += 1;
        }
      }
    }
  }
  assert.equal(compared, MEMO_HULL_TYPE_IDS.length * MEMO_MODULE_TYPE_IDS.length * 2);
  assert.ok(modified > 0, "no sample pair was modified by its skills or hull; the sample is wrong");
});

// The comparison above only catches a key that separates too little if the two
// things it wrongly merges price differently. So assert that they do, first,
// and then that one shared skill map keeps them apart.
// Stock 261115.2 Dogma graph: a fitted module's map comes from the graph, which
// takes the module's group from its type, as the client does. The LU per-module
// memo that keyed on the item's own groupID is gone with it, so a hand-regrouped
// item no longer prices differently and that half of this case was dropped;
// the host-category half still separates two answers through one skill map.
test("the memo separates a module by its host's category", { skip }, () => {
  // The variation holds the type ID still and changes one field the walk reads,
  // so a key that ignored that field would hand the first answer to the second.
  // The structure host is the same Raven with an explicit category, because
  // `resolveItemCategoryID` reads the item's own field before its type's -- and
  // a structure's location modifiers may come from `structureID`, never
  // `shipID`.
  const raven = { itemID: 600638, typeID: 638, flag: 0 };
  const ravenAsStructure = { ...raven, itemID: 600639, categoryID: 65 };
  const turret = memoModuleItem(2969);

  const priceWith = (skillMap, ship, item) => buildEffectiveFittedModuleAttributeMap(
    ship, item, skillMap, [item], {},
  );
  const changed = (left, right) => Object.keys(left).filter((key) => left[key] !== right[key]);

  // Uncached, one fresh map per call: this is what the answers are.
  const onRaven = priceWith(memoPilot(), raven, turret);
  const onStructure = priceWith(memoPilot(), ravenAsStructure, turret);
  assert.ok(
    changed(onRaven, onStructure).length > 0,
    "the sample turret must price differently on a structure host, or this proves nothing",
  );

  // Cached, one map for all four: the first answer must not be handed to the
  // rest, and the first must still be right after the others have written.
  const shared = memoPilot();
  assert.deepEqual(priceWith(shared, raven, turret), onRaven, "ship host first");
  assert.deepEqual(priceWith(shared, ravenAsStructure, turret), onStructure, "structure host after");
  assert.deepEqual(priceWith(shared, raven, turret), onRaven, "ship host again, last");
});

test("a caller writing to a memoized module map does not poison the next one", { skip }, () => {
  const shared = memoPilot();
  const ship = { itemID: 600638, typeID: 638, flag: 0 };
  const moduleItem = memoModuleItem(2404);

  const first = buildEffectiveFittedModuleAttributeMap(
    ship, moduleItem, shared, [moduleItem], {},
  );
  const attributeID = Number(Object.keys(first)[0]);
  const original = first[attributeID];
  first[attributeID] = -1;

  assert.equal(
    buildEffectiveFittedModuleAttributeMap(
      ship, moduleItem, shared, [moduleItem], {},
    )[attributeID],
    original,
    "the memo holds modifier entries, not the map they are applied to",
  );
});
