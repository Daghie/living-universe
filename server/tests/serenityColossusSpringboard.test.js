"use strict";

// A module's own PostPercent self-modifier, run off an attribute a location
// pass wrote — and the four Tranquility effects of that shape that must not run.
//
// Serenity mounts XL turrets on its Colossus hulls through a two-stage dogma
// springboard rather than a special turret: the hull pre-assigns
// `ColossusRoleBonus1Springboard` (5550) = -99 onto every fitted item requiring
// a named capital turret skill, and effect 11933 on the turret post-percents its
// own `power` by whatever 5550 then holds. 137,500 MW becomes 1,375, which is
// what lets a Quad Mega Pulse Laser II sit on a 14,755 MW hull.
//
// Stage one has always worked here unmodified. Stage two was filtered out by
// `applySelfAdditiveModifiersFromLocationSources`, which re-ran a module's own
// `itemID` rows only at ModAdd. The gate is now the property the operation was
// standing in for — the source attribute no longer reads what the module's own
// type declares — and this file is what holds that widening to its measured
// shape.
//
// Stock 261115.2 Dogma graph: since that port, fitted-module maps come from the
// graph (dogma/evaluator/fitGraph), which runs every self ItemModifier as the
// client does; applySelfAdditiveModifiersFromLocationSources is gone. The
// springboard cases hold unchanged; the Barrage case now proves its mutators are
// no-ops, and the SDE scan below still guards the shape.
//
// The fixture is the importer's own output for the two hulls, cut to the rows
// these cases touch. Regenerate it rather than editing it by hand; the recipe
// is in docs/SERENITY-SPRINGBOARD.md.

const isolation = require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const referenceData = require("./helpers/referenceData");

const FIXTURE = path.join(__dirname, "fixtures", "serenityColossusSpringboard.json");

const CRESCENT = 89107;    // energy-turret Colossus; springboard names skill 20327
const GABRIEL = 78589;     // projectile Colossus; springboard names skill 21667
const REVELATION = 19720;  // Tranquility dreadnought, the untouched control
const LASER = 37296;       // Quad Mega Pulse Laser II, 137,500 MW
const CANNON = 37304;      // Quad 800mm Repeating Cannon II, 110,000 MW

// A projectile turret carrying the Barrage mutators (253/254) and a hull that
// bonuses its damage multiplier, so the location pass really does rewrite the
// attribute those mutators would read from. This is the case the widened gate
// has to decline.
const AUTOCANNON = 490;    // 220mm Vulcan AutoCannon I, a medium projectile turret
const RUPTURE = 629;       // effect 4472 post-percents medium projectile damage
const ATTRIBUTE_DAMAGE_MULTIPLIER = 64;
const ATTRIBUTE_SHADOW_BARRAGE_DAMAGE = 326;
const ATTRIBUTE_SHADOW_BARRAGE_FALLOFF = 328;
const ATTRIBUTE_FALLOFF = 158;
const ATTRIBUTE_BARRAGE_DAMAGE_MUTATOR = 324;
const ATTRIBUTE_BARRAGE_FALLOFF_MUTATOR = 325;

// Serenity's rows have to be written into the scratch store BEFORE
// referenceData junctions the played world's tables over the same names —
// `linkTables` leaves a table that is already there alone, which is the seam
// this uses. A junctioned table points at the world somebody is playing and is
// never written to.
let stagedDogma = null;

function stageSerenityDogma(dataDir) {
  const live = referenceData.LIVE_DATA_DIR;
  if (!fs.existsSync(path.join(live, "typeDogma", "data.json"))) {
    return `no generated world at ${live} -- run SetupEveJS.bat`;
  }

  const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  const read = (table) =>
    JSON.parse(fs.readFileSync(path.join(live, table, "data.json"), "utf8"));
  const write = (table, value) => {
    fs.mkdirSync(path.join(dataDir, table), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, table, "data.json"),
      JSON.stringify(value),
      "utf8",
    );
  };

  const dogma = read("typeDogma");
  Object.assign(dogma.attributeTypesByID, fixture.attributeTypes);
  Object.assign(dogma.effectTypesByID, fixture.effectTypes);
  Object.assign(dogma.typesByTypeID, fixture.types);
  for (const [typeID, effectIDs] of Object.entries(fixture.effectAppends)) {
    const record = dogma.typesByTypeID[typeID];
    if (!record) {
      return `target build has no type ${typeID} to overlay`;
    }
    for (const effectID of effectIDs) {
      if (!record.effects.includes(effectID)) {
        record.effects.push(effectID);
      }
    }
    record.effectCount = record.effects.length;
  }
  dogma.counts = {
    ...dogma.counts,
    types: Object.keys(dogma.typesByTypeID).length,
    attributeTypes: Object.keys(dogma.attributeTypesByID).length,
    effectTypes: Object.keys(dogma.effectTypesByID).length,
  };
  write("typeDogma", dogma);

  const shipDogma = read("shipDogmaAttributes");
  Object.assign(shipDogma.attributeTypesByID, fixture.attributeTypes);
  Object.assign(shipDogma.shipAttributesByTypeID, fixture.shipAttributeRows);
  shipDogma.counts = {
    ...shipDogma.counts,
    ships: Object.keys(shipDogma.shipAttributesByTypeID).length,
  };
  write("shipDogmaAttributes", shipDogma);

  const appendRows = (table, field, rows) => {
    const value = read(table);
    const known = new Set(value[field].map((row) => row.typeID));
    for (const row of rows) {
      if (!known.has(row.typeID)) {
        value[field].push(row);
      }
    }
    value.count = value[field].length;
    write(table, value);
  };
  // itemTypes is 17 MB and the dogma path does not read a hull's identity row,
  // so it is left junctioned. shipTypes is small and `getShipSlotCounts` does
  // read it.
  appendRows("shipTypes", "ships", fixture.shipTypeRows);

  stagedDogma = dogma;
  return null;
}

const stagingFailure = stageSerenityDogma(isolation.dataDir);
const reference = referenceData.linkReferenceData();
const skip = stagingFailure || (reference.available ? false : reference.reason);

const fitting = require(path.join(
  __dirname,
  "..",
  "src/services/fitting/liveFittingState.js",
));
const {
  getHullBonusSkillTypeIDs,
} = require(path.join(
  __dirname,
  "..",
  "src/services/fitting/hullBonusSkillAuthority.js",
));

// A hull's typeBonus skills default to level zero when they are absent, so a
// per-level bonus does nothing without them. Asked for by hull rather than
// named, because a hard-coded skill ID is how a fit test ends up proving
// something about the wrong ship.
function pilotWithHullBonusSkills(shipTypeID, skillLevel = 5) {
  const skillMap = new Map();
  for (const skillTypeID of getHullBonusSkillTypeIDs(shipTypeID)) {
    skillMap.set(skillTypeID, {
      typeID: skillTypeID,
      skillLevel,
      trainedSkillLevel: skillLevel,
      effectiveSkillLevel: skillLevel,
    });
  }
  return skillMap;
}

function powerNeed(shipTypeID, turretTypeID) {
  const ship = { itemID: 900000 + shipTypeID, typeID: shipTypeID, flag: 0 };
  const turret = { itemID: 910000 + shipTypeID, typeID: turretTypeID, flag: 27, flagID: 27 };
  return fitting.getEffectiveModuleResourceLoad(
    ship,
    turret,
    new Map(),
    [turret],
    {},
  ).powerLoad;
}

test("the hull's springboard reaches the turret's own powergrid need", { skip }, () => {
  assert.equal(fitting.getTypeAttributeValue(LASER, "power"), 137500);
  assert.equal(fitting.getTypeAttributeValue(CANNON, "power"), 110000);

  // Stage one on its own: the -99 lands on the turret, and only on the hull
  // whose springboard names the skill that turret requires.
  const springboardValue = (shipTypeID, turretTypeID) => {
    const ship = { itemID: 900000 + shipTypeID, typeID: shipTypeID, flag: 0 };
    const turret = { itemID: 910000 + shipTypeID, typeID: turretTypeID, flag: 27, flagID: 27 };
    return fitting.buildEffectiveFittedModuleAttributeMap(
      ship,
      turret,
      new Map(),
      [turret],
      {},
    )[5550];
  };
  assert.equal(springboardValue(CRESCENT, LASER), -99);
  assert.equal(springboardValue(GABRIEL, CANNON), -99);
  assert.equal(springboardValue(REVELATION, LASER), undefined);

  // And stage two off it. The cross pairs are the point: each Colossus names a
  // different capital turret skill, so a rule that discounted both turrets on
  // both hulls would be wrong in a way the matching pairs cannot see.
  assert.equal(powerNeed(CRESCENT, LASER), 1375);
  assert.equal(powerNeed(GABRIEL, CANNON), 1100);
  assert.equal(powerNeed(CRESCENT, CANNON), 110000);
  assert.equal(powerNeed(GABRIEL, LASER), 137500);
  assert.equal(powerNeed(REVELATION, LASER), 137500);
  assert.equal(powerNeed(REVELATION, CANNON), 110000);
});

// Stock 261115.2 Dogma graph: the module map now runs every self ItemModifier,
// as the client's Dogma does. Effects 253 and 254 pre-assign the turret's live
// damageMultiplier (64) into 326 and its falloff (158) into 328, then
// post-percent each by 324 / 325, which nothing in the SDE writes. So the shadow
// attributes are plain copies of the live values and the mutators change
// nothing. (Before the port LU's own map never ran these rows at all.)
test("the Barrage mutators copy the live values and change nothing on a hull that bonuses them", { skip }, () => {
  const declared = fitting.getTypeAttributeValue(AUTOCANNON, "damageMultiplier");
  const ship = { itemID: 900001, typeID: RUPTURE, flag: 0 };
  const turret = { itemID: 910001, typeID: AUTOCANNON, flag: 27, flagID: 27 };
  const attributes = fitting.buildEffectiveFittedModuleAttributeMap(
    ship,
    turret,
    pilotWithHullBonusSkills(RUPTURE),
    [turret],
    {},
  );

  // The case is only worth anything if the hull really did rewrite the
  // attribute effect 253 reads its source from. Assert that first, so this
  // never passes because nothing happened.
  assert.ok(
    attributes[ATTRIBUTE_DAMAGE_MULTIPLIER] > declared,
    `the Rupture's bonus should raise damageMultiplier above ${declared}, ` +
    `got ${attributes[ATTRIBUTE_DAMAGE_MULTIPLIER]}`,
  );

  // 253 and 254 pre-assign, then post-percent by 324 / 325. Those sources are
  // written by nothing in the SDE (the next case proves it), so each shadow
  // attribute is exactly the live value it copied.
  assert.equal(attributes[ATTRIBUTE_SHADOW_BARRAGE_DAMAGE], attributes[ATTRIBUTE_DAMAGE_MULTIPLIER]);
  assert.equal(attributes[ATTRIBUTE_SHADOW_BARRAGE_FALLOFF], attributes[ATTRIBUTE_FALLOFF]);
  assert.equal(attributes[ATTRIBUTE_BARRAGE_DAMAGE_MUTATOR], undefined);
  assert.equal(attributes[ATTRIBUTE_BARRAGE_FALLOFF_MUTATOR], undefined);
});

// The safety argument for the widened gate, asserted against the data rather
// than restated. If a future SDE adds an effect that writes one of these four
// source attributes onto a fitted module, the mutator that reads it starts
// running and this fails — which is the notice we want.
test("no passive self-PostPercent source attribute is written onto a fitted module", { skip }, () => {
  const effects = Object.entries(stagedDogma.effectTypesByID);

  const sourceAttributes = new Map();
  for (const [effectID, effect] of effects) {
    for (const modifier of effect.modifierInfo || []) {
      if (
        modifier.func === "ItemModifier" &&
        modifier.domain === "itemID" &&
        modifier.operation === 6 &&
        effect.effectCategoryID !== 5 &&
        Number.isInteger(modifier.modifyingAttributeID)
      ) {
        sourceAttributes.set(modifier.modifyingAttributeID, Number(effectID));
      }
    }
  }

  // 324/325 (Barrage), 807 (elite industrial fleet capacity), 1821 (war ally
  // cost), and Serenity's own 5550 once its effect is in the build.
  assert.deepEqual(
    [...sourceAttributes.keys()].sort((left, right) => left - right),
    [324, 325, 807, 1821, 5550],
  );

  for (const [effectID, effect] of effects) {
    for (const modifier of effect.modifierInfo || []) {
      if (!sourceAttributes.has(modifier.modifiedAttributeID)) {
        continue;
      }
      // Only a `Location*` modifier fans out across the items in a location and
      // so can land on a fitted module. An `ItemModifier` writes one item's own
      // map whatever its domain — effect 1282 writes 807 onto the elite
      // industrial hull itself at `shipID`, and 4985 writes 1821 onto a skill —
      // which is why the function is what is checked rather than the domain.
      const reachesFittedModule = String(modifier.func || "").startsWith("Location");
      const isSpringboard = modifier.modifiedAttributeID === 5550;
      assert.ok(
        isSpringboard || !reachesFittedModule,
        `effect ${effectID} (${effect.name}) writes attribute ` +
        `${modifier.modifiedAttributeID} onto every item in a location via ` +
        `${modifier.func}, and a passive self-PostPercent modifier reads it. ` +
        `Re-measure the Dogma graph's self PostPercent handling before ` +
        `shipping this.`,
      );
    }
  }
});
