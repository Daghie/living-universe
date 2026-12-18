"use strict";
// The strict security ore authority with the corridor tier and the moon ore family. World
// data, the dungeon authority and corridor membership are injected fakes; the catalog
// arithmetic, allocation determinism and validation run without a game store.
const test = require("node:test");
const assert = require("node:assert/strict");
const authority = require("../src/services/mining/oreAnomalySecurityAuthority");
const policy = require("../src/services/mining/lowsecResourcePolicy");

const { SECURITY_TIER } = authority;
const SYSTEMS = {
  1: { solarSystemID: 1, regionID: 10000002, security: 0.95 },
  2: { solarSystemID: 2, regionID: 10000002, security: 0.6 },
  3: { solarSystemID: 3, regionID: 10000016, security: 0.3 },
  4: { solarSystemID: 4, regionID: 10000016, security: 0.3 },
  5: { solarSystemID: 5, regionID: 10000015, security: -0.4 },
  6: { solarSystemID: 6, regionID: 10000070, security: 0.3 },
};
const CORRIDOR = new Set([4]);

function descriptorsFromPolicy() {
  const byID = new Map();
  for (const band of Object.values(policy.BANDS)) {
    for (const entry of policy.anomalyCatalog(band)) {
      byID.set(entry.templateID, { templateID: entry.templateID, sourceDungeonID: entry.sourceDungeonID, resolvedName: entry.expectedName, siteFamily: "ore", siteKind: "anomaly" });
    }
  }
  for (const family of policy.MOON_FAMILIES) {
    const id = policy.moonTemplateID(family);
    byID.set(id, { templateID: id, resolvedName: family.name, siteFamily: "ore", siteKind: "anomaly" });
  }
  return byID;
}

function install({ templates = descriptorsFromPolicy(), corridor = CORRIDOR } = {}) {
  authority._testing.setDependenciesForTests({
    worldData: { getSolarSystemByID: id => SYSTEMS[id] || null },
    dungeonAuthority: {
      getTemplateByID: id => templates.get(id) || null,
      getTemplateByIDReadOnly: id => templates.get(id) || null,
      getTemplateSelectionDescriptorByID: id => templates.get(id) || null,
      isBannedDungeonTemplateRecord: () => false,
    },
    pirateFactionPolicy: { isSpecialSpaceSystem: (id, record) => Number(record && record.regionID) === 10000070 },
    corridorAdmits: id => corridor.has(Number(id)),
  });
  return templates;
}

test.afterEach(() => authority._testing.setDependenciesForTests(null));

test("tiers follow security, special space and corridor membership", () => {
  install();
  assert.equal(authority.resolveSecurityTierForSystemID(1), SECURITY_TIER.HIGHSEC_09_TO_10);
  assert.equal(authority.resolveSecurityTierForSystemID(2), SECURITY_TIER.HIGHSEC_05_TO_08);
  assert.equal(authority.resolveSecurityTierForSystemID(3), SECURITY_TIER.LOWSEC_01_TO_04);
  assert.equal(authority.resolveSecurityTierForSystemID(4), SECURITY_TIER.LOWSEC_CORRIDOR);
  assert.equal(authority.resolveSecurityTierForSystemID(5), SECURITY_TIER.NULLSEC_00_AND_BELOW);
  assert.equal(authority.resolveSecurityTierForSystemID(6), SECURITY_TIER.SPECIAL_SPACE);
  assert.equal(authority.resolveSecurityTierForSystemID(31000001), SECURITY_TIER.WORMHOLE);
  assert.equal(authority.resolveSecurityTierForSystemID(999), SECURITY_TIER.UNKNOWN);
  assert.equal(authority.resolveSecurityTier(SYSTEMS[3], { corridor: true }), SECURITY_TIER.LOWSEC_CORRIDOR);
});

test("each family sees only its own tier catalogs", () => {
  install();
  assert.deepEqual(authority.eligibleTiers("ore"), [SECURITY_TIER.HIGHSEC_05_TO_08, SECURITY_TIER.LOWSEC_01_TO_04, SECURITY_TIER.LOWSEC_CORRIDOR, SECURITY_TIER.NULLSEC_00_AND_BELOW]);
  assert.deepEqual(authority.eligibleTiers("moon_ore"), [SECURITY_TIER.LOWSEC_CORRIDOR]);
  assert.deepEqual(authority.eligibleTiers("gas"), []);
  assert.equal(authority.isStrictSecurityFamily("ore"), true);
  assert.equal(authority.isStrictSecurityFamily("moon_ore"), true);
  assert.equal(authority.isStrictSecurityFamily("combat"), false);
  assert.equal(authority.isEligibleSecurityTier(SECURITY_TIER.HIGHSEC_09_TO_10), false, "0.9+ still hosts no ore anomalies");
  assert.equal(authority.isEligibleSecurityTier(SECURITY_TIER.LOWSEC_01_TO_04, "moon_ore"), false);
  assert.equal(authority.isEligibleSecurityTier(SECURITY_TIER.LOWSEC_CORRIDOR, "moon_ore"), true);
  const highsecNames = authority.listCatalogEntries(SECURITY_TIER.HIGHSEC_05_TO_08).map(e => e.expectedName);
  assert.ok(highsecNames.every(name => /Veldspar|Asteroid Belt Remnants/.test(name)), highsecNames.join(", "));
  assert.ok(authority.listCatalogEntries(SECURITY_TIER.LOWSEC_01_TO_04).every(e => /Omber|Kernite|Asteroid Belt Remnants/.test(e.expectedName)));
  assert.ok(authority.listCatalogEntries(SECURITY_TIER.LOWSEC_CORRIDOR).some(e => /Crokite/.test(e.expectedName)));
  assert.deepEqual(authority.listAllowedSourceDungeonIDs(SECURITY_TIER.NULLSEC_00_AND_BELOW), [1565, 1455, 1564, 1562, 1558, 1563, 1559]);
  assert.deepEqual(authority.listAllowedTemplateIDs(SECURITY_TIER.LOWSEC_CORRIDOR, "moon_ore"), policy.MOON_FAMILIES.map(policy.moonTemplateID));
  assert.deepEqual(authority.listAllowedSourceDungeonIDs(SECURITY_TIER.LOWSEC_CORRIDOR, "moon_ore"), []);
  assert.equal(authority.listEligibleTemplatesForSystem(4, "moon_ore").length, 5);
  assert.equal(authority.listEligibleTemplatesForSystem(3, "moon_ore").length, 0);
  assert.equal(authority.listEligibleTemplatesForSystem(2).length, 5);
});

test("an Omber deposit persisted in highsec is replaced and allowed templates are retained", () => {
  const templates = install();
  const omber = templates.get("client-dungeon:1345"), veldspar = templates.get("client-dungeon:12245");
  assert.equal(authority.isTemplateAllowedInTier(omber, SECURITY_TIER.HIGHSEC_05_TO_08), false);
  assert.equal(authority.isTemplateAllowedInTier(omber, SECURITY_TIER.LOWSEC_01_TO_04), true);
  assert.equal(authority.isTemplateAllowedInSystem(veldspar, 2), true);
  const allocation = authority.allocateTemplatesForSystem({ systemID: 2, configuredCount: 3,
    existingSlots: [{ slotIndex: 0, template: omber }, { slotIndex: 1, template: veldspar }] });
  assert.equal(allocation.securityTier, SECURITY_TIER.HIGHSEC_05_TO_08);
  assert.equal(allocation.assignments[0].allocationReason, "replaced_wrong_security_template");
  assert.equal(allocation.assignments[1].allocationReason, "retained_allowed_unique_template");
  assert.equal(allocation.assignments[2].allocationReason, "filled_empty_slot");
  const ids = allocation.assignments.map(a => a.template.templateID);
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.every(id => authority.listAllowedTemplateIDs(SECURITY_TIER.HIGHSEC_05_TO_08).includes(id)));
  assert.deepEqual(authority.allocateTemplatesForSystem({ systemID: 2, configuredCount: 3 }).assignments.map(a => a.template.templateID),
    authority.allocateTemplatesForSystem({ systemID: 2, configuredCount: 3 }).assignments.map(a => a.template.templateID), "deterministic");
  assert.throws(() => authority.allocateTemplatesForSystem({ systemID: 2, configuredCount: 6 }), /ORE_SECURITY_CATALOG_TOO_SMALL/);
  assert.throws(() => authority.allocateTemplatesForSystem({ systemID: 3, family: "moon_ore", configuredCount: 1 }), /ORE_SECURITY_CATALOG_TOO_SMALL/);
});

test("moon fields allocate only in corridor systems and rarer tiers appear less often", () => {
  install();
  const counts = {};
  for (let systemID = 100; systemID < 700; systemID++) {
    SYSTEMS[systemID] = { solarSystemID: systemID, regionID: 10000016, security: 0.2 };
    CORRIDOR.add(systemID);
    const allocation = authority.allocateTemplatesForSystem({ systemID, family: "moon_ore", configuredCount: 1 });
    assert.equal(allocation.securityTier, SECURITY_TIER.LOWSEC_CORRIDOR);
    const id = allocation.assignments[0].template.templateID;
    counts[id] = (counts[id] || 0) + 1;
  }
  const r4 = counts[policy.moonTemplateID(policy.MOON_FAMILIES[0])] || 0, r64 = counts[policy.moonTemplateID(policy.MOON_FAMILIES[4])] || 0;
  assert.ok(r4 > 200 && r64 < 60 && r64 > 0, JSON.stringify(counts));
  const rotated = authority.allocateTemplatesForSystem({ systemID: 100, family: "moon_ore", configuredCount: 1,
    existingSlots: [{ slotIndex: 0, template: { templateID: policy.moonTemplateID(policy.MOON_FAMILIES[0]) } }],
    forceRotateSlotIndexes: [0], rotationIndexes: { 0: 1 } });
  assert.notEqual(rotated.assignments[0].template.templateID, policy.moonTemplateID(policy.MOON_FAMILIES[0]));
  for (let systemID = 100; systemID < 700; systemID++) { delete SYSTEMS[systemID]; CORRIDOR.delete(systemID); }
});

test("validation checks both catalogs, refuses client identities for moon fields and scopes validity per family", () => {
  install();
  const ore = authority.validateAuthority({ configuredCount: 3 });
  assert.equal(ore.valid, true, JSON.stringify(ore.errors));
  assert.equal(ore.minimumPoolSize, 5);
  assert.deepEqual(ore.otherFamilyErrors, []);
  const moon = authority.validateAuthority({ configuredCount: 1, family: "moon_ore" });
  assert.equal(moon.valid, true, JSON.stringify(moon.errors));
  assert.equal(moon.minimumPoolSize, 5);
  assert.equal(authority.validateAuthority({ configuredCount: 6 }).errors[0].code, "configured_count_exceeds_minimum_pool");
  assert.equal(authority.validateAuthority({ family: "gas" }).errors[0].code, "unknown_strict_security_family");
  const templates = descriptorsFromPolicy();
  for (const family of policy.MOON_FAMILIES) templates.delete(policy.moonTemplateID(family));
  install({ templates });
  const withoutMoonPack = authority.validateAuthority({ configuredCount: 3 });
  assert.equal(withoutMoonPack.valid, true, "the ore family stays valid when the moon pack is absent");
  assert.ok(withoutMoonPack.otherFamilyErrors.every(e => e.code === "template_not_found" && e.family === "moon_ore"));
  assert.throws(() => authority.assertAuthority({ configuredCount: 1, family: "moon_ore" }), /ORE_ANOMALY_SECURITY_AUTHORITY_INVALID/);
  const hijacked = descriptorsFromPolicy();
  hijacked.get(policy.moonTemplateID(policy.MOON_FAMILIES[0])).sourceDungeonID = 5524;
  install({ templates: hijacked });
  assert.ok(authority.validateAuthority({ family: "moon_ore" }).errors.some(e => e.code === "template_source_dungeon_id_mismatch"));
  assert.equal(authority.resolveTemplateIdentity({ templateID: "client-dungeon:1464" }), "dungeon:1464");
  assert.equal(authority.resolveTemplateIdentity({ templateID: "living-universe:moon-ore:r4:v1" }), "template:living-universe:moon-ore:r4:v1");
  const descriptor = authority.getDescriptor();
  assert.deepEqual(descriptor.families, ["ore", "moon_ore"]);
  assert.equal(descriptor.authorityVersion, 2);
});
