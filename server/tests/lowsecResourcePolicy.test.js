"use strict";
// The shared lowsec resource policy: which ore families each band keeps, what enrichment
// may add, what the moon ore fields look like, and that the checked-in moon ore content
// pack is exactly what the policy builds. Pure arithmetic plus two JSON reads from the
// repository's own content-packs folder; no game store.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const fs = require("node:fs");
const path = require("node:path");
const policy = require("../src/services/mining/lowsecResourcePolicy");
const moonGenerator = require("../src/services/structure/moonCompositionPackGenerator");
const { validateContentPack } = require("../src/contentPacks/contentPackManager");
const { buildPack, PACK_ID } = require("../../tools/build-lowsec-moon-ore-pack");
const real = require("./helpers/realDungeonBase");

const PACK_PATH = path.join(__dirname, "../../content-packs/living-universe-lowsec-moon-ore-1.0.0.json");
const ORE_PACK_PATH = path.join(__dirname, "../../content-packs/evejs-ore-anomalies-1.3.1.json");
const VELDSPAR = 1230, VELDSPAR_IV = 46689, OMBER = 1227, KERNITE = 20, GNEISS = 1229, BISTOT = 1223, DARK_OCHRE = 1232, ZEOLITES = 45490;

test("families carry verified type IDs and every ore family has exactly one tier", () => {
  assert.equal(policy.familyForTypeID(DARK_OCHRE), "Dark Ochre");
  assert.equal(policy.familyForTypeID(BISTOT), "Bistot");
  assert.equal(policy.familyForTypeID(VELDSPAR_IV), "Veldspar");
  assert.equal(policy.familyForTypeID(ZEOLITES), null);
  const seen = new Set();
  for (const family of Object.values(policy.FAMILIES)) {
    assert.ok(Object.values(policy.TIERS).includes(family.tier));
    for (const typeID of family.typeIDs) { assert.ok(!seen.has(typeID), `type ${typeID} in two families`); seen.add(typeID); }
  }
  assert.deepEqual(policy.FAMILY_NAMES_BY_TIER.basic, ["Veldspar", "Scordite", "Pyroxeres", "Plagioclase"]);
  assert.deepEqual(policy.FAMILY_NAMES_BY_TIER.deep, ["Bistot", "Arkonor", "Mercoxit"]);
  assert.deepEqual(Object.fromEntries(policy.MOON_FAMILIES.map(f => [f.tier, [...f.typeIDs]])), moonGenerator.MOON_ORES_BY_TIER);
});

test("bands follow the shared security rule and corridor membership", () => {
  assert.equal(policy.resolveResourceBand({ security: 0.9 }), "highsec");
  assert.equal(policy.resolveResourceBand({ security: 0.45 }), "highsec");
  assert.equal(policy.resolveResourceBand({ security: 0.3 }), "lowsec");
  assert.equal(policy.resolveResourceBand({ security: 0.3, corridor: true }), "corridor");
  assert.equal(policy.resolveResourceBand({ security: -0.2, corridor: true }), "nullsec");
  assert.equal(policy.resolveResourceBand({ security: 0 }), "nullsec");
  assert.equal(policy.resolveResourceBand({ security: null }), null);
});

test("highsec keeps basic ore only, lowsec adds the progression, corridors add the advanced families, nullsec is untouched", () => {
  const rows = [VELDSPAR, VELDSPAR_IV, OMBER, KERNITE, GNEISS, BISTOT, ZEOLITES].map(typeID => ({ typeID }));
  assert.deepEqual(policy.filterOrePool(rows, "highsec").map(r => r.typeID), [VELDSPAR, VELDSPAR_IV]);
  assert.deepEqual(policy.filterOrePool(rows, "lowsec").map(r => r.typeID), [VELDSPAR, VELDSPAR_IV, OMBER, KERNITE]);
  assert.deepEqual(policy.filterOrePool(rows, "corridor").map(r => r.typeID), [VELDSPAR, VELDSPAR_IV, OMBER, KERNITE, GNEISS]);
  assert.deepEqual(policy.filterOrePool(rows, "nullsec"), rows);
  assert.equal(policy.isTypeAllowedInBand(OMBER, "highsec"), false);
  assert.equal(policy.isTypeAllowedInBand(ZEOLITES, "corridor"), false, "moon geology has a separate pool from ordinary enrichment");
  assert.equal(policy.isTypeAllowedInBand(ZEOLITES, "nullsec"), true);
  const highsec = policy.enrichmentPlan("highsec");
  assert.equal(highsec.always, false);
  assert.ok(highsec.candidates.every(c => policy.FAMILY_NAMES_BY_TIER.basic.includes(c.familyName)));
  assert.ok(highsec.candidates.every(c => c.typeID !== VELDSPAR_IV), "IV-Grade is never spawned by enrichment");
  assert.deepEqual([...new Set(policy.enrichmentPlan("lowsec").candidates.map(c => c.familyName))], ["Omber", "Kernite"]);
  const corridor = policy.enrichmentPlan("corridor");
  assert.equal(corridor.always, true);
  assert.ok(corridor.candidates.some(c => c.familyName === "Gneiss") && corridor.candidates.some(c => c.familyName === "Crokite"));
  // #254/#264 owner: every mineral must be minable (3 Oct 2026): every faction needs Morphite.
  assert.ok(corridor.candidates.some(c => c.familyName === "Mercoxit"));
  assert.ok(!corridor.candidates.some(c => ["Bistot", "Arkonor"].includes(c.familyName)), "other deep families stay in nullsec");
  assert.equal(policy.enrichmentPlan("nullsec"), null);
});

test("anomaly catalogs never advertise a family the band's belts forbid, and highsec anomalies are basic", () => {
  // All three Remnant entries are spawn-only (advertise: false, W52 for low-sec/corridor and R39 for highsec):
  // the site MIX holds no Veldspar in any tier, so anomaly 5641 adds no family to any band's index. Veldspar is
  // a belt family in all three and highsec's own deposits advertise it, so this loop still bites if an entry
  // advertises a forbidden family.
  for (const band of ["highsec", "lowsec", "corridor"]) {
    const allowed = policy.allowedFamilies(band);
    for (const family of policy.anomalyFamilies(band)) assert.ok(allowed.includes(family), `${band} anomaly advertises ${family}`);
  }
  assert.deepEqual(policy.anomalyFamilies("highsec"), ["Plagioclase", "Scordite", "Veldspar"]); // from its Veldspar deposits, not the Remnant
  assert.ok(!policy.anomalyFamilies("lowsec").includes("Veldspar"), "the low-sec Remnant is a spawn, not a source");
  assert.ok(!policy.anomalyFamilies("corridor").includes("Veldspar"), "the corridor Remnant is a spawn, not a source");
  assert.ok(policy.anomalyFamilies("nullsec").includes("Bistot"));
  const ids = new Set();
  for (const band of Object.values(policy.BANDS)) for (const entry of policy.anomalyCatalog(band)) {
    assert.ok(entry.sourceDungeonID === 5641 || !ids.has(entry.sourceDungeonID), `dungeon ${entry.sourceDungeonID} in two bands`); // Remnants: hs, ls, corridor (28 Nov)
    ids.add(entry.sourceDungeonID);
  }
});

test("effective resources include moon belts in their approved bands, independently of ordinary pools", () => {
  const highsec = policy.describeSystemResources({ band: "highsec", staticTypeIDs: [VELDSPAR, OMBER] });
  assert.deepEqual(highsec.beltTypeIDs,
    [...policy.enrichmentPlan("highsec").candidates.map(c => c.typeID), ...policy.moonBelts.typeIDs("highsec")].sort((a, b) => a - b));
  assert.ok(!highsec.typeIDs.includes(OMBER));
  assert.deepEqual(highsec.moonTypeIDs, policy.moonBelts.typeIDs("highsec"));
  assert.ok(highsec.moonTypeIDs.includes(ZEOLITES));
  const thin = policy.describeSystemResources({ band: "lowsec", staticTypeIDs: [] });
  assert.ok(thin.beltTypeIDs.includes(OMBER) && thin.beltTypeIDs.includes(KERNITE), "an empty lowsec pool is enriched");
  const corridor = policy.describeSystemResources({ band: "corridor", staticTypeIDs: [VELDSPAR] });
  assert.ok(corridor.beltTypeIDs.includes(GNEISS));
  assert.ok(corridor.anomalyTypeIDs.includes(DARK_OCHRE));
  assert.deepEqual(corridor.moonTypeIDs, policy.moonBelts.typeIDs("corridor"));
  assert.ok(!corridor.typeIDs.includes(ZEOLITES));
  assert.ok(corridor.typeIDs.includes(45510), "R64 in all lowsec");
  const nullsec = policy.describeSystemResources({ band: "nullsec", staticTypeIDs: [BISTOT, OMBER] });
  assert.deepEqual(nullsec.beltTypeIDs, [...new Set([BISTOT, OMBER, ...policy.moonBelts.typeIDs("nullsec")])].sort((a, b) => a - b));
  assert.deepEqual(nullsec.moonTypeIDs, policy.moonBelts.typeIDs("nullsec"));
});

test("enrichment triggers on either thin-pool limit, or a forced corridor plan", () => {
  const abundant = ["Veldspar", "Scordite", "Pyroxeres", "Plagioclase"]
    .flatMap(name => policy.FAMILIES[name].typeIDs.slice(0, 3));
  const describe = (staticTypeIDs, band = "lowsec") => policy.describeSystemResources({ band, staticTypeIDs, moonBeltTypeIDs: [] }).beltTypeIDs;
  assert.deepEqual(describe(abundant), [...abundant].sort((a, b) => a - b), "12 types and 4 families do not trigger enrichment");
  const tenTypes = abundant.slice(0, 10);
  assert.deepEqual(describe(tenTypes), [...tenTypes].sort((a, b) => a - b), "10 types and 4 families are the non-thin boundary");
  assert.ok(describe(tenTypes.slice(1)).includes(KERNITE), "9 types across 4 families trigger enrichment");
  const threeFamilies = ["Veldspar", "Scordite", "Pyroxeres"].flatMap(name => policy.FAMILIES[name].typeIDs);
  assert.ok(describe(threeFamilies).includes(KERNITE), "12 types across 3 families trigger enrichment");
  assert.ok(describe(abundant, "corridor").includes(GNEISS), "corridor enrichment is forced even for a full pool");
  assert.ok(!describe(abundant).includes(GNEISS), "enrichment keeps the band's allowed families");
});

test("moon ore templates are Living Universe identities with sixteen rocks and no client dungeon", () => {
  for (const family of policy.MOON_FAMILIES) {
    const template = policy.buildMoonOreTemplate(family, { typeNames: { 45490: "Zeolites" } });
    assert.equal(template.templateID, `living-universe:moon-ore:${family.key}:v1`);
    assert.equal(template.sourceDungeonID, undefined);
    assert.equal(template.siteFamily, "ore"); assert.equal(template.siteKind, "anomaly");
    assert.equal(template.entryObjectTypeID, 28356);
    assert.deepEqual(template.securityBands, ["lowsec"]);
    assert.equal(template.populationHints.miningRocks.length, 16);
    assert.deepEqual([...new Set(template.populationHints.miningRocks.map(r => r.typeID))], [...family.typeIDs]);
    assert.ok(template.populationHints.miningRocks.every(r => r.count === 1 && r.quantity === family.quantityPerRock && r.positionOffset));
    assert.deepEqual(template.resourceComposition.oreTypeIDs, [...family.typeIDs]);
  }
  assert.equal(policy.buildMoonOreTemplate(policy.MOON_FAMILIES[0], { typeNames: { 45490: "Zeolites" } }).populationHints.miningRocks[0].label, "Zeolites");
  const weights = policy.MOON_FAMILIES.map(f => f.weight);
  assert.deepEqual(weights, [...weights].sort((a, b) => b - a), "rarity increases with tier");
});

test("the checked-in moon ore pack is the policy's own output and validates as a content pack", () => {
  const pack = JSON.parse(fs.readFileSync(PACK_PATH, "utf8"));
  const validation = validateContentPack(pack);
  assert.equal(validation.id, PACK_ID);
  assert.equal(validation.dungeonTemplateCount, policy.MOON_FAMILIES.length);
  const typeNames = {};
  for (const template of Object.values(pack.payload.dungeon.templatesByID)) {
    for (const rock of template.populationHints.miningRocks) typeNames[rock.typeID] = rock.label;
  }
  const rebuilt = buildPack({ version: pack.manifest.version, typeNames });
  assert.equal(rebuilt.manifest.payloadSha256, pack.manifest.payloadSha256, "regenerate with tools/build-lowsec-moon-ore-pack.js");
  const profile = pack.payload.dungeon.spawnProfilesByFamily[policy.MOON_SPAWN_FAMILY];
  assert.equal(profile.enabled, false, "legacy templates remain loadable, new artificial fields are disabled");
  assert.equal(profile.selectionAuthority, "strict_security_ore");
  assert.deepEqual(profile.bands, ["lowsec"]);
  assert.ok(profile.systemSpawnChance > 0 && profile.systemSpawnChance < 1);
  for (const templateID of Object.keys(pack.payload.dungeon.templatesByID)) {
    assert.ok(policy.MOON_FAMILIES.some(f => policy.moonTemplateID(f) === templateID));
  }
});

test("every ordinary anomaly the policy names exists in the official ore pack with that name and family", { timeout: 60_000, skip: real.skipReason() }, () => {
  // Stock 261126.2 ore rows are bindings: name and composition are resolved at merge time.
  const templates = real.mergedPack("evejs-ore-anomalies-1.3.1.json").templates;
  for (const band of Object.values(policy.BANDS)) {
    for (const entry of policy.anomalyCatalog(band)) {
      const template = templates[entry.templateID];
      assert.ok(template, `${entry.templateID} missing from the ore pack`);
      assert.equal(template.resolvedName, entry.expectedName);
      assert.equal(template.siteFamily, "ore"); assert.equal(template.siteKind, "anomaly");
      const families = new Set(template.resourceComposition.oreTypeIDs.map(policy.familyForTypeID).filter(Boolean));
      // Belt Remnants: the pack's template is Veldspar and the catalog entry keeps only that family (highsec
      // advertises it, RV2 F1; low-sec and corridor are spawn-only, W52); the rare content is patched onto the
      // site and discovered there, never advertised.
      if (entry.sourceDungeonID === 5641) { assert.deepEqual([...entry.families], ["Veldspar"]); continue; }
      assert.deepEqual([...families].sort(), [...entry.families].sort(), `${entry.expectedName} families`);
      if (band !== "nullsec") for (const family of families) assert.ok(policy.allowedFamilies(band).includes(family));
    }
  }
  for (const family of policy.MOON_FAMILIES) assert.equal(templates[policy.moonTemplateID(family)], undefined, "moon identities are not client templates");
});

// Draft (owner decides): livingEconomyEmpireDeepOresEnabled also puts Arkonor and Bistot in
// corridor belts. Off, every band's answer is exactly the frozen tables'; on, only corridor belts change.
test("empire deep ores: off, corridor belts are unchanged; on, corridor belts can carry Arkonor and Bistot", (t) => {
  const config = require("../src/config");
  const before = config.livingEconomyEmpireDeepOresEnabled;
  t.after(() => { config.livingEconomyEmpireDeepOresEnabled = before; });
  const ARKONOR = 22, BISTOT = 1223, CROKITE = 1225, VELDSPAR = 1230;
  const bands = ["highsec", "lowsec", "corridor", "nullsec"];
  const snapshot = () => bands.map(band => ({ band, families: policy.allowedFamilies(band), plan: policy.enrichmentPlan(band),
    resources: policy.describeSystemResources({ band, staticTypeIDs: [VELDSPAR] }) }));
  config.livingEconomyEmpireDeepOresEnabled = false;
  const off = snapshot();
  assert.deepEqual(off.find(row => row.band === "corridor").families, policy.BELT_FAMILIES_BY_BAND.corridor);
  assert.deepEqual(off.find(row => row.band === "corridor").plan.candidates.map(c => c.familyName),
    policy.ENRICHMENT_BY_BAND.corridor.families.flatMap(name => Array(policy.BELT_VARIANT_COUNT).fill(name)));
  assert.equal(policy.isTypeAllowedInBand(ARKONOR, "corridor"), false);
  config.livingEconomyEmpireDeepOresEnabled = true;
  const on = snapshot();
  config.livingEconomyEmpireDeepOresEnabled = undefined;
  assert.deepEqual(snapshot(), on, "unset is on since b35: identical to the ON snapshot");
  config.livingEconomyEmpireDeepOresEnabled = true;
  for (const band of ["highsec", "nullsec"]) {
    assert.deepEqual(on.find(row => row.band === band), off.find(row => row.band === band), `${band} unchanged`);
  }
  {
    // ordinary lowsec: the deep roll is per belt (R39), so a system description without its
    // belts' rolled families is identical either way; the caller adds exactly what rolled.
    const lo = on.find(row => row.band === "lowsec"), lf = off.find(row => row.band === "lowsec");
    assert.deepEqual({ ...lo, resources: null }, { ...lf, resources: null }, "lowsec rules unchanged");
    assert.deepEqual(lo.resources, lf.resources, "no band-wide deep add: the roll is per belt");
    const rolled = policy.describeSystemResources({ band: "lowsec", staticTypeIDs: [VELDSPAR],
      deepBeltTypeIDs: policy.FAMILIES.Bistot.typeIDs.slice(0, policy.BELT_VARIANT_COUNT) });
    const added = rolled.beltTypeIDs.filter(id => !lf.resources.beltTypeIDs.includes(id));
    assert.deepEqual(added, policy.FAMILIES.Bistot.typeIDs.slice(0, policy.BELT_VARIANT_COUNT), "a rolled Bistot belt adds exactly its three grades");
    assert.deepEqual(rolled.anomalyTypeIDs, lf.resources.anomalyTypeIDs);
  }
  assert.equal(policy.isTypeAllowedInBand(ARKONOR, "corridor"), true);
  assert.equal(policy.isTypeAllowedInBand(BISTOT, "corridor"), true);
  assert.equal(policy.isTypeAllowedInBand(ARKONOR, "lowsec"), false, "ordinary lowsec still has none");
  const corridor = on.find(row => row.band === "corridor").resources;
  for (const id of [ARKONOR, 17425, 17426, BISTOT, 17428, 17429]) assert.ok(corridor.beltTypeIDs.includes(id), `corridor belts can supply ${id}`);
  assert.ok(!corridor.beltTypeIDs.includes(46678), "IV-Grade never spawns");
  assert.ok(corridor.beltTypeIDs.includes(CROKITE), "Crokite was already a corridor belt ore");
  assert.deepEqual(corridor.anomalyTypeIDs, off.find(row => row.band === "corridor").resources.anomalyTypeIDs, "anomalies unchanged");
});
