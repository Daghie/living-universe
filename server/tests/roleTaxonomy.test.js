"use strict";

// The role taxonomy, and the three places that used to declare it separately.
//
// The bug this test exists for is not a crash. `mining_support` was in two of
// the three role tables and missing from the third, so every mining support
// pilot in the world was titled "Independent Capsuleer" and nothing anywhere
// said so. A missing declaration is one `||` away from a plausible answer,
// which is why the checks below are about *completeness* rather than values.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const governancePath = "server/src/space/npc/governance";

const roleTaxonomy = require(path.join(repoRoot, governancePath, "roleTaxonomy"));
const {
  EQUIPMENT_BANDS,
  validateDoctrine,
} = require(path.join(repoRoot, governancePath, "npcDoctrineGovernance"));

test("every declared role declares all of it", () => {
  const roles = roleTaxonomy.listRoles();
  assert.ok(roles.length > 0, "no roles declared -- this would pass vacuously");

  for (const role of roles) {
    const definition = roleTaxonomy.getRoleDefinition(role);
    assert.ok(
      String(definition.title || "").trim(),
      `${role}: no title -- this is the hole mining_support fell through`,
    );
    assert.ok(
      Array.isArray(definition.capabilities) && definition.capabilities.length > 0,
      `${role}: no capabilities`,
    );
    assert.ok(
      String(definition.shipDisplaySuffix || "").trim(),
      `${role}: no ship display suffix`,
    );
    assert.equal(typeof definition.armedResponder, "boolean", `${role}: armedResponder untyped`);
    assert.ok(Array.isArray(definition.subprofiles), `${role}: subprofiles is not a list`);
  }
});

test("the equipment band list is the taxonomy's band list", () => {
  assert.deepEqual(
    Object.values(EQUIPMENT_BANDS).sort(),
    [...roleTaxonomy.TIERS].sort(),
    "the band policy and the taxonomy's band list have drifted apart",
  );
  for (const tier of roleTaxonomy.TIERS) {
    assert.equal(roleTaxonomy.isDeclaredTier(tier), true, `${tier} is not a declared band`);
  }
  assert.equal(roleTaxonomy.isDeclaredTier("mythical"), false);
});

// The correction. This file, and npcDoctrineGovernance.js beside it, used to
// say the band and the skill tier were one axis under two names. Measuring the
// 416 imported packages against our five bands collapsed three of his four
// tiers into `elite`, so they are two axes and the taxonomy declares both.
test("the skill tier axis is not the equipment band axis", () => {
  const bands = new Set(roleTaxonomy.TIERS);
  const overlap = roleTaxonomy.listSkillTiers().filter((tier) => bands.has(tier));
  assert.deepEqual(overlap, [], "a value that is both a band and a skill tier is ambiguous");

  for (const tier of roleTaxonomy.listSkillTiers()) {
    assert.equal(roleTaxonomy.isDeclaredSkillTier(tier), true, `${tier} is not a declared tier`);
  }
  assert.equal(roleTaxonomy.isDeclaredSkillTier("elite"), false, "a band is not a tier");
  assert.equal(roleTaxonomy.isDeclaredSkillTier("prodigy"), false);

  // Unset is legal: the 240 doctrines authored before this axis existed do not
  // declare one, and they must keep validating.
  assert.equal(roleTaxonomy.isDeclaredSkillTier(""), true);
  assert.equal(roleTaxonomy.isDeclaredSkillTier(undefined), true);
});

test("the skill tiers are ordered greenest first, and an unset tier sorts below them", () => {
  const ranks = roleTaxonomy.listSkillTiers().map((tier) => roleTaxonomy.skillTierRank(tier));
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), "the ladder is not in order");
  assert.ok(
    roleTaxonomy.skillTierRank("entry") < roleTaxonomy.skillTierRank("specialist"),
    "a specialist must outrank an entry pilot",
  );
  assert.equal(roleTaxonomy.skillTierRank(""), -1);
});

test("a capability list is a copy, so a caller cannot poison the declaration", () => {
  const first = roleTaxonomy.getRoleCapabilities("miner");
  first.push("wormhole_survey");
  assert.deepEqual(roleTaxonomy.getRoleCapabilities("miner"), [
    "mining",
    "resource_survey",
    "industrial_haul",
    "shuttle",
  ]);
});

test("an undeclared role reads as itself rather than as nothing", () => {
  // The behaviour the flight-family registry depended on before the taxonomy
  // existed, kept because the living universe uses `traffic` as the role of an
  // actor that has not been given one.
  assert.deepEqual(roleTaxonomy.getRoleCapabilities("cartographer"), ["cartographer"]);
  assert.deepEqual(roleTaxonomy.getRoleCapabilities(null), ["traffic"]);
  assert.equal(roleTaxonomy.getShipDisplaySuffix("cartographer"), "Shuttle");
  assert.equal(roleTaxonomy.isArmedResponder("cartographer"), false);
});

test("the flight-family registry reads the declaration rather than a copy", () => {
  const flightRoles = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/flightFamilies/roles",
  ));

  // The armed set the runtime reads is derived, not a second table.
  assert.deepEqual(
    [...flightRoles.ARMED_RESPONDER_ROLES].sort(),
    roleTaxonomy.listArmedResponderRoles().sort(),
  );
  for (const role of roleTaxonomy.listRoles()) {
    assert.deepEqual(
      flightRoles.buildCapabilities(role),
      roleTaxonomy.getRoleCapabilities(role),
      `${role}: the flight-family view has drifted from the declaration`,
    );
    assert.equal(
      flightRoles.getShipDisplaySuffix(role),
      roleTaxonomy.getShipDisplaySuffix(role),
    );
  }
});

test("the title mining_support never had", () => {
  // Six roles had titles, seven had capabilities, and the missing one titled
  // every mining support pilot in the world "Independent Capsuleer".
  const fallback = roleTaxonomy.getRoleTitle("traffic");
  for (const role of roleTaxonomy.listAuthorableRoles()) {
    assert.notEqual(
      roleTaxonomy.getRoleTitle(role),
      fallback,
      `${role} still falls through to the default title`,
    );
  }
  assert.equal(roleTaxonomy.getRoleTitle("mining_support"), "Independent Mining Support Pilot");
});

test("a doctrine whose role nobody declared is refused", { skip }, () => {
  const legal = {
    doctrineID: "scratch_undeclared_role",
    role: "cartographer",
    equipmentBand: "standard",
    shipTypeID: 672, // Shuttle
    modules: [],
    charges: [],
    droneBay: [],
    pilotSkills: [],
  };
  const result = validateDoctrine(legal, {});
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "NPC_DOCTRINE_ROLE_NOT_DECLARED");
  assert.ok(
    Array.isArray(result.data.declaredRoles) && result.data.declaredRoles.includes("miner"),
    "the failure should name the roles that are declared",
  );

  // The same fit with a declared role gets past the taxonomy check.
  const declared = validateDoctrine({ ...legal, role: "shuttle" }, {});
  assert.equal(declared.success, true, `${declared.errorMsg} ${JSON.stringify(declared.data)}`);
});

test("a subprofile outside its role's declared list is refused", { skip }, () => {
  const base = {
    doctrineID: "scratch_subprofile",
    role: "miner",
    equipmentBand: "standard",
    shipTypeID: 32880, // Venture
    modules: [],
    charges: [],
    droneBay: [],
    pilotSkills: [],
  };

  const good = validateDoctrine(
    { ...base, miningProfile: { resourceFamily: "ore", operatingBand: "entry" } },
    {},
  );
  assert.equal(good.success, true, `${good.errorMsg} ${JSON.stringify(good.data)}`);
  assert.equal(good.data.subprofile, "entry");

  const bad = validateDoctrine(
    { ...base, miningProfile: { resourceFamily: "ore", operatingBand: "moon_goo" } },
    {},
  );
  assert.equal(bad.success, false);
  assert.equal(bad.errorMsg, "NPC_DOCTRINE_SUBPROFILE_NOT_DECLARED");
});

test("a skill tier outside the declared four is refused", { skip }, () => {
  const base = {
    doctrineID: "scratch_skill_tier",
    role: "miner",
    equipmentBand: "standard",
    shipTypeID: 32880, // Venture
    modules: [],
    charges: [],
    droneBay: [],
    pilotSkills: [],
    miningProfile: { resourceFamily: "ore", operatingBand: "entry" },
  };

  const good = validateDoctrine({ ...base, skillTier: "competent" }, {});
  assert.equal(good.success, true, `${good.errorMsg} ${JSON.stringify(good.data)}`);
  assert.equal(good.data.skillTier, "competent");

  // The failure this axis exists to catch: authoring a band where a tier goes.
  const bad = validateDoctrine({ ...base, skillTier: "elite" }, {});
  assert.equal(bad.success, false);
  assert.equal(bad.errorMsg, "NPC_DOCTRINE_SKILL_TIER_NOT_DECLARED");

  // A doctrine that declares no tier is flyable by anyone and still validates.
  const unset = validateDoctrine(base, {});
  assert.equal(unset.success, true, `${unset.errorMsg} ${JSON.stringify(unset.data)}`);
  assert.equal(unset.data.skillTier, "");
});

test("every authored doctrine's role and subprofile are declared", { skip }, () => {
  const registry = require(path.join(repoRoot, governancePath, "npcCatalogRegistry"));
  const undeclared = [];
  let checked = 0;

  for (const { file, doctrines } of registry.listAllDoctrines()) {
    for (const doctrine of doctrines) {
      checked += 1;
      if (!roleTaxonomy.isAuthorableRole(doctrine.role)) {
        undeclared.push(`${file}/${doctrine.doctrineID}: role "${doctrine.role}"`);
        continue;
      }
      const subprofile = roleTaxonomy.resolveDoctrineSubprofile(doctrine);
      if (!roleTaxonomy.isDeclaredSubprofile(doctrine.role, subprofile)) {
        undeclared.push(
          `${file}/${doctrine.doctrineID}: ${doctrine.role} subprofile "${subprofile}"`,
        );
      }
      const skillTier = roleTaxonomy.resolveDoctrineSkillTier(doctrine);
      if (!roleTaxonomy.isDeclaredSkillTier(skillTier)) {
        undeclared.push(`${file}/${doctrine.doctrineID}: skill tier "${skillTier}"`);
      }
    }
  }

  assert.ok(checked > 0, "no doctrines were checked -- this would pass vacuously");
  assert.deepEqual(
    undeclared,
    [],
    `${undeclared.length} of ${checked} doctrines use something roleTaxonomy.js does not declare`,
  );
});
