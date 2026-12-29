"use strict";

// The owner's ore anomalies (numbers of 28 Nov, OWNER EXCEPTION 23 Dec 18:25), exactly as in LU 1.0.2: which ore
// sites each kind of space offers and how often, richer lists in the pirate corridors of low-sec, moon ore as a
// family of its own, the rare Asteroid Belt Remnants, and in Curse only LU's own 3-12 sites per system.
// It answers in place of stock's services/mining/oreAnomalySecurityAuthority.js (last line there); the numbers are in
// services/mining/lowsecResourcePolicy.js, beltRemnantSite.js and curseMiningSites.js.
// AUTHORITY_VERSION is part of every saved ore site: 2 keeps the sites of a 1.0.2 world with what is mined out of
// them. Any other number replaces each of them once, full again.

// THE switch: false = stock's ore sites, also in Curse (LU's own Curse sites then stand beside them). What lies in
// the Asteroid Belt Remnants is beltRemnantSite.js, called by dungeonAuthority.js either way.
const ON = true;

const {
  cloneValue,
} = require("../common/clone");
const {
  toFiniteNumber,
} = require("../common/numbers");

const path = require("path");

const lowsecResourcePolicy = require(path.join(__dirname, "../services/mining/lowsecResourcePolicy"));
const securityBands = require(path.join(__dirname, "../space/securityBands"));

// Runtime dependencies resolve lazily and can be replaced for tests, so the catalog
// arithmetic below runs without world data, dungeon tables or a game store.
const deps = {
  worldData: null,
  dungeonAuthority: null,
  pirateFactionPolicy: null,
  corridorAdmits: null,
};

function worldData() {
  if (!deps.worldData) deps.worldData = require(path.join(__dirname, "../space/worldData"));
  return deps.worldData;
}

function dungeonAuthority() {
  if (!deps.dungeonAuthority) deps.dungeonAuthority = require(path.join(__dirname, "../services/dungeon/dungeonAuthority"));
  return deps.dungeonAuthority;
}

function pirateFactionPolicy() {
  if (!deps.pirateFactionPolicy) deps.pirateFactionPolicy = require(path.join(__dirname, "../space/npc/pirateFactionPolicy"));
  return deps.pirateFactionPolicy;
}

// Corridor membership comes from the lowsec corridor authority, derived once per world and
// cached there; this is a Set lookup per call. The question is `enriches` rather than
// `admits`: the advanced deposits belong to the half of each pirate region that carries the
// band, not to every system a pirate happens to roam.
function corridorAdmits(systemID) {
  if (!deps.corridorAdmits) {
    const corridors = require(path.join(__dirname, "../space/npc/ambientTraffic/livingLowsecCorridors"));
    deps.corridorAdmits = (id) => {
      const authority = corridors.forWorld(worldData());
      return (authority.enriches || authority.admits).call(authority, id);
    };
  }
  return deps.corridorAdmits(systemID) === true;
}

const AUTHORITY_VERSION = 2;
const AUTHORED_FOR_CLIENT_BUILD = 3475087;
const LAST_VALIDATED_SDE_BUILD = 3484357;

const SECURITY_TIER = Object.freeze({
  HIGHSEC_09_TO_10: "highsec_0_9_to_1_0",
  HIGHSEC_05_TO_08: "highsec_0_5_to_0_8",
  LOWSEC_01_TO_04: "lowsec_0_1_to_0_4",
  // Lowsec admitted by the corridor authority: the advanced deposits and moon fields live here.
  LOWSEC_CORRIDOR: "lowsec_corridor",
  NULLSEC_00_AND_BELOW: "nullsec_0_0_and_below",
  WORMHOLE: "wormhole_excluded",
  SPECIAL_SPACE: "special_space_excluded",
  UNKNOWN: "unknown_excluded",
});

// Asteroid Belt Remnants (5641) is offered in highsec, lowsec and corridor tiers alike (LU decision, 28 Nov).
const SHARED_ACROSS_TIERS = Object.freeze(new Set([5641]));
const ORE_FAMILY = "ore";
const MOON_FAMILY = lowsecResourcePolicy.MOON_SPAWN_FAMILY;

const SOURCE_REFS = Object.freeze({
  ccpCatalystMiningContent: Object.freeze({
    title: "EVE Online: Catalyst Expansion Notes - Mining Content",
    url: "https://www.eveonline.com/fr/news/view/catalyst-expansion-notes",
  }),
  ccpResourceDistribution1812: Object.freeze({
    title: "EVE Online: Patch Notes 18.12 - Resource Distribution",
    url: "https://www.eveonline.com/news/view/patch-notes-version-18-12",
  }),
  ccpSde: Object.freeze({
    title: "EVE Developer Documentation: Static Data Export",
    url: "https://developers.eveonline.com/docs/services/static-data/",
  }),
  livingUniverseLowsecResourcePolicy: Object.freeze({
    title: "Living Universe: lowsec resource policy",
    url: "docs/LOWSEC-RESOURCE-POLICY.md",
  }),
});

function entry(sourceDungeonID, expectedName, weight = 1) {
  return Object.freeze({
    sourceDungeonID,
    templateID: `client-dungeon:${sourceDungeonID}`,
    expectedName,
    weight,
  });
}

function bandEntries(band) {
  return Object.freeze(lowsecResourcePolicy.anomalyCatalog(band).map((row) => entry(row.sourceDungeonID, row.expectedName, row.weight)));
}

// Ordinary ore anomalies by tier, authored in lowsecResourcePolicy. Moon ore fields are a
// second family that only the corridor tier admits; their entries carry no client dungeon
// and are ranked by tier rarity weight.
const CATALOG_BY_FAMILY = Object.freeze({
  [ORE_FAMILY]: Object.freeze({
    [SECURITY_TIER.HIGHSEC_05_TO_08]: bandEntries(lowsecResourcePolicy.BANDS.HIGHSEC),
    [SECURITY_TIER.LOWSEC_01_TO_04]: bandEntries(lowsecResourcePolicy.BANDS.LOWSEC),
    [SECURITY_TIER.LOWSEC_CORRIDOR]: bandEntries(lowsecResourcePolicy.BANDS.CORRIDOR),
    [SECURITY_TIER.NULLSEC_00_AND_BELOW]: bandEntries(lowsecResourcePolicy.BANDS.NULLSEC),
  }),
  [MOON_FAMILY]: Object.freeze({
    [SECURITY_TIER.LOWSEC_CORRIDOR]: Object.freeze(lowsecResourcePolicy.MOON_FAMILIES.map((family) => Object.freeze({
      sourceDungeonID: 0,
      templateID: lowsecResourcePolicy.moonTemplateID(family),
      expectedName: family.name,
      weight: family.weight,
    }))),
  }),
});

const CATALOG_BY_TIER = CATALOG_BY_FAMILY[ORE_FAMILY];
const ELIGIBLE_TIERS = Object.freeze(Object.keys(CATALOG_BY_TIER));

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function normalizeFamily(family) {
  const normalized = String(family == null ? "" : family).trim().toLowerCase();
  return normalized || ORE_FAMILY;
}

function isStrictSecurityFamily(family) {
  return Object.prototype.hasOwnProperty.call(CATALOG_BY_FAMILY, normalizeFamily(family));
}

function catalogForFamily(family) {
  return CATALOG_BY_FAMILY[normalizeFamily(family)] || {};
}

function eligibleTiers(family) {
  return Object.keys(catalogForFamily(family));
}
function isWormholeSystemID(systemID) {
  const numericSystemID = toInt(systemID, 0);
  return numericSystemID >= 31_000_000 && numericSystemID <= 31_999_999;
}

// Pure classification of one system record. `options.corridor` tells it whether the corridor
// authority admits the system; resolveSecurityTierForSystemID supplies that at runtime.
function resolveSecurityTier(systemRecord, options = {}) {
  const record = systemRecord && typeof systemRecord === "object"
    ? systemRecord
    : null;
  const systemID = toInt(
    record && (record.solarSystemID ?? record.systemID),
    toInt(systemRecord, 0),
  );
  if (isWormholeSystemID(systemID)) {
    return SECURITY_TIER.WORMHOLE;
  }
  if (!record) {
    return SECURITY_TIER.UNKNOWN;
  }
  if (pirateFactionPolicy().isSpecialSpaceSystem(systemID, record)) {
    return SECURITY_TIER.SPECIAL_SPACE;
  }
  const security = Number(record.securityStatus ?? record.security);
  if (!Number.isFinite(security)) {
    return SECURITY_TIER.UNKNOWN;
  }
  // 0.85 is this ladder's own split inside highsec, for ore richness; the highsec line itself
  // is space/securityBands', so it moves with everything else rather than on its own.
  if (security >= 0.85) {
    return SECURITY_TIER.HIGHSEC_09_TO_10;
  }
  if (securityBands.isHighsecSecurityStatus(security)) {
    return SECURITY_TIER.HIGHSEC_05_TO_08;
  }
  if (security >= 0) {
    return options.corridor === true ? SECURITY_TIER.LOWSEC_CORRIDOR : SECURITY_TIER.LOWSEC_01_TO_04;
  }
  return SECURITY_TIER.NULLSEC_00_AND_BELOW;
}

function resolveSecurityTierForSystemID(systemID) {
  const numericSystemID = toInt(systemID, 0);
  if (isWormholeSystemID(numericSystemID)) {
    return SECURITY_TIER.WORMHOLE;
  }
  const systemRecord = worldData().getSolarSystemByID(numericSystemID) || null;
  const tier = resolveSecurityTier(systemRecord);
  if (tier !== SECURITY_TIER.LOWSEC_01_TO_04) {
    return tier;
  }
  return corridorAdmits(numericSystemID) ? SECURITY_TIER.LOWSEC_CORRIDOR : tier;
}

function isEligibleSecurityTier(tier, family = ORE_FAMILY) {
  return Object.prototype.hasOwnProperty.call(catalogForFamily(family), String(tier || ""));
}

function listCatalogEntries(tier, family = ORE_FAMILY) {
  return cloneValue(catalogForFamily(family)[String(tier || "")] || []);
}

function listAllowedSourceDungeonIDs(tier, family = ORE_FAMILY) {
  return listCatalogEntries(tier, family).map((row) => row.sourceDungeonID).filter((id) => id > 0);
}

function listAllowedTemplateIDs(tier, family = ORE_FAMILY) {
  return listCatalogEntries(tier, family).map((row) => row.templateID);
}

function listEligibleTemplatesForTier(tier, family = ORE_FAMILY) {
  return listAllowedTemplateIDs(tier, family)
    .map((templateID) => dungeonAuthority().getTemplateByID(templateID))
    .filter(Boolean);
}

function listEligibleTemplatesForSystem(systemID, family = ORE_FAMILY) {
  return listEligibleTemplatesForTier(resolveSecurityTierForSystemID(systemID), family);
}

// The shared frozen authority views, paired with their IDs. Selection only
// reads templates; callers get a private copy of the ones they are handed.
function listEligibleTemplateViewsForTier(tier, family = ORE_FAMILY) {
  return listAllowedTemplateIDs(tier, family)
    .map((templateID) => ({
      templateID,
      view: dungeonAuthority().getTemplateByIDReadOnly(templateID),
    }))
    .filter((entry) => entry.view);
}

// LU: takes the family, since the moon-ore family has its own catalog per tier.
function countEligibleTemplatesForSystem(systemID, family = ORE_FAMILY) {
  return listEligibleTemplateViewsForTier(resolveSecurityTierForSystemID(systemID), family).length;
}

function hashValue(value) {
  let state = toInt(value, 0) >>> 0;
  state = Math.imul(state ^ (state >>> 16), 0x45d9f3b);
  state = Math.imul(state ^ (state >>> 16), 0x45d9f3b);
  state ^= state >>> 16;
  return state >>> 0;
}

function hashText(value) {
  const normalized = String(value == null ? "" : value).trim();
  let state = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    state = hashValue(state + normalized.charCodeAt(index));
  }
  return state >>> 0;
}

function getSlotIndex(slot) {
  return Math.max(
    0,
    toInt(
      slot && slot.slotIndex,
      toInt(slot && slot.metadata && slot.metadata.slotIndex, 0),
    ),
  );
}

function getRotationIndex(slot) {
  return Math.max(
    0,
    toInt(
      slot && slot.rotationIndex,
      toInt(slot && slot.metadata && slot.metadata.rotationIndex, 0),
    ),
  );
}

function buildAllocationError(code, details = {}) {
  const error = new Error(`${code}: ${JSON.stringify(details)}`);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function resolveTemplateSourceDungeonID(template) {
  const direct = toInt(template && template.sourceDungeonID, 0);
  if (direct > 0) {
    return direct;
  }
  const match = /^client-dungeon:(\d+)$/i.exec(String(template && template.templateID || ""));
  return match ? toInt(match[1], 0) : 0;
}

// A client template is identified by its source dungeon; an authored template (the moon
// fields) by its templateID. Both are strings here so one Set can hold either.
function resolveTemplateIdentity(template) {
  const sourceDungeonID = resolveTemplateSourceDungeonID(template);
  if (sourceDungeonID > 0) {
    return `dungeon:${sourceDungeonID}`;
  }
  const templateID = String(template && template.templateID || "").trim();
  return templateID ? `template:${templateID}` : "";
}

function catalogIdentity(catalogEntry) {
  return catalogEntry.sourceDungeonID > 0
    ? `dungeon:${catalogEntry.sourceDungeonID}`
    : `template:${catalogEntry.templateID}`;
}

function catalogWeightFor(template, tier, family) {
  const identity = resolveTemplateIdentity(template);
  const row = (catalogForFamily(family)[String(tier || "")] || []).find((candidate) => catalogIdentity(candidate) === identity);
  return Math.max(0.000001, toFiniteNumber(row && row.weight, 1));
}

function allocateTemplatesForSystem(options = {}) {
  const systemID = Math.max(0, toInt(options.systemID, 0));
  const family = normalizeFamily(options.family);
  const configuredCount = Math.max(0, toInt(options.configuredCount, 0));
  const securityTier = resolveSecurityTierForSystemID(systemID);
  const catalog = listEligibleTemplateViewsForTier(securityTier, family);
  if (configuredCount <= 0) {
    return {
      systemID,
      family,
      securityTier,
      configuredCount,
      catalogSize: catalog.length,
      assignments: [],
    };
  }
  if (catalog.length < configuredCount) {
    throw buildAllocationError("ORE_SECURITY_CATALOG_TOO_SMALL", {
      systemID,
      family,
      securityTier,
      configuredCount,
      catalogSize: catalog.length,
    });
  }

  const existingBySlot = new Map();
  for (const rawSlot of Array.isArray(options.existingSlots) ? options.existingSlots : []) {
    const slotIndex = getSlotIndex(rawSlot);
    if (slotIndex >= configuredCount || existingBySlot.has(slotIndex)) {
      continue;
    }
    const template = rawSlot && rawSlot.template && typeof rawSlot.template === "object"
      ? rawSlot.template
      : dungeonAuthority().getTemplateByID(String(rawSlot && rawSlot.templateID || "").trim());
    existingBySlot.set(slotIndex, {
      slotIndex,
      rotationIndex: getRotationIndex(rawSlot),
      template,
    });
  }

  const forcedRotationSlots = new Set(
    (Array.isArray(options.forceRotateSlotIndexes) ? options.forceRotateSlotIndexes : [])
      .map((entryValue) => Math.max(0, toInt(entryValue, 0)))
      .filter((entryValue) => entryValue < configuredCount),
  );
  const rotationIndexes = options.rotationIndexes && typeof options.rotationIndexes === "object"
    ? options.rotationIndexes
    : {};
  const assignments = new Array(configuredCount).fill(null);
  const usedIdentities = new Set();
  const previousIdentityBySlot = new Map();
  const vacancyReasonsBySlot = new Map();
  const weighted = (catalogForFamily(family)[securityTier] || []).some((row) => toFiniteNumber(row.weight, 1) !== 1);

  for (let slotIndex = 0; slotIndex < configuredCount; slotIndex += 1) {
    const existing = existingBySlot.get(slotIndex) || null;
    const template = existing && existing.template || null;
    const identity = resolveTemplateIdentity(template);
    if (identity) {
      previousIdentityBySlot.set(slotIndex, identity);
    }
    if (forcedRotationSlots.has(slotIndex)) {
      vacancyReasonsBySlot.set(slotIndex, "forced_rotation");
      continue;
    }
    if (!template || !isTemplateAllowedInTier(template, securityTier, family)) {
      vacancyReasonsBySlot.set(
        slotIndex,
        existing ? "wrong_security_or_unknown_template" : "empty_slot",
      );
      continue;
    }
    if (usedIdentities.has(identity)) {
      vacancyReasonsBySlot.set(slotIndex, "duplicate_template");
      continue;
    }
    usedIdentities.add(identity);
    assignments[slotIndex] = {
      slotIndex,
      rotationIndex: Math.max(
        0,
        toInt(rotationIndexes[slotIndex], existing && existing.rotationIndex),
      ),
      template,
      retained: true,
      allocationReason: "retained_allowed_unique_template",
    };
  }

  for (let slotIndex = 0; slotIndex < configuredCount; slotIndex += 1) {
    if (assignments[slotIndex]) {
      continue;
    }
    const existing = existingBySlot.get(slotIndex) || null;
    const rotationIndex = Math.max(
      0,
      toInt(rotationIndexes[slotIndex], existing && existing.rotationIndex),
    );
    const previousIdentity = previousIdentityBySlot.get(slotIndex) || "";
    let available = catalog.filter((entry) => !usedIdentities.has(resolveTemplateIdentity(entry.view)));
    if (forcedRotationSlots.has(slotIndex) && previousIdentity) {
      const withoutPrevious = available.filter((entry) => resolveTemplateIdentity(entry.view) !== previousIdentity);
      if (withoutPrevious.length > 0) {
        available = withoutPrevious;
      }
    }
    // Deterministic per (system, slot, rotation). Uniform catalogs keep the original hash
    // order; a weighted catalog ranks by log(u) / weight so rarer tiers appear less often
    // without any per-system state.
    const rankOf = (template) => {
      const identity = resolveTemplateIdentity(template);
      const hash = hashText(["strict-security-ore", family, systemID, slotIndex, rotationIndex, identity].join(":"));
      if (!weighted) {
        return hash;
      }
      const unit = (hash + 1) / 4294967297;
      return -Math.log(unit) / catalogWeightFor(template, securityTier, family);
    };
    available.sort((left, right) => {
      const delta = rankOf(left.view) - rankOf(right.view);
      return delta || resolveTemplateIdentity(left.view).localeCompare(resolveTemplateIdentity(right.view));
    });
    const template = available[0]
      ? dungeonAuthority().getTemplateByID(available[0].templateID)
      : null;
    if (!template) {
      throw buildAllocationError("ORE_SECURITY_ALLOCATION_EXHAUSTED", {
        systemID,
        family,
        securityTier,
        configuredCount,
        slotIndex,
        usedIdentities: [...usedIdentities],
      });
    }
    usedIdentities.add(resolveTemplateIdentity(template));
    const vacancyReason = vacancyReasonsBySlot.get(slotIndex) || "empty_slot";
    assignments[slotIndex] = {
      slotIndex,
      rotationIndex,
      template,
      retained: false,
      allocationReason: vacancyReason === "forced_rotation"
        ? "rotated_to_distinct_allowed_template"
        : vacancyReason === "duplicate_template"
          ? "replaced_duplicate_template"
          : vacancyReason === "wrong_security_or_unknown_template"
            ? "replaced_wrong_security_template"
            : "filled_empty_slot",
    };
  }

  return {
    systemID,
    family,
    securityTier,
    configuredCount,
    catalogSize: catalog.length,
    assignments,
  };
}

function isTemplateAllowedInTier(template, tier, family = ORE_FAMILY) {
  const identity = resolveTemplateIdentity(template);
  return Boolean(identity) &&
    (catalogForFamily(family)[String(tier || "")] || []).some((row) => catalogIdentity(row) === identity);
}

function isTemplateAllowedInSystem(template, systemID, family = ORE_FAMILY) {
  return isTemplateAllowedInTier(template, resolveSecurityTierForSystemID(systemID), family);
}

function validateAuthority(options = {}) {
  const errors = [];
  const warnings = [];
  const family = normalizeFamily(options.family);
  const families = Object.keys(CATALOG_BY_FAMILY);
  const identitiesByFamily = new Map(families.map((name) => [name, new Set()]));

  for (const catalogFamily of families) {
    const allIdentities = identitiesByFamily.get(catalogFamily);
    for (const tier of eligibleTiers(catalogFamily)) {
      const entries = CATALOG_BY_FAMILY[catalogFamily][tier] || [];
      const tierIdentities = new Set();
      for (const catalogEntry of entries) {
        const sourceDungeonID = toInt(catalogEntry && catalogEntry.sourceDungeonID, 0);
        const authored = catalogFamily !== ORE_FAMILY;
        if (!authored && sourceDungeonID <= 0) {
          errors.push({ code: "invalid_source_dungeon_id", family: catalogFamily, tier, sourceDungeonID });
          continue;
        }
        if (authored && sourceDungeonID > 0) {
          // The moon fields must not take over a client dungeon identity.
          errors.push({ code: "authored_template_claims_client_dungeon", family: catalogFamily, tier, sourceDungeonID, templateID: catalogEntry.templateID });
          continue;
        }
        const identity = catalogIdentity(catalogEntry);
        if (tierIdentities.has(identity)) {
          errors.push({ code: "duplicate_source_dungeon_id_in_tier", family: catalogFamily, tier, sourceDungeonID, templateID: catalogEntry.templateID });
        }
        tierIdentities.add(identity);
        if (allIdentities.has(identity) && !SHARED_ACROSS_TIERS.has(sourceDungeonID)) {
          errors.push({ code: "source_dungeon_id_shared_across_tiers", family: catalogFamily, tier, sourceDungeonID, templateID: catalogEntry.templateID });
        }
        allIdentities.add(identity);
        if (!(toFiniteNumber(catalogEntry.weight, 1) > 0)) {
          errors.push({ code: "invalid_catalog_weight", family: catalogFamily, tier, templateID: catalogEntry.templateID });
        }

        // Validation reads only catalog identity and selection metadata.  Keep it
        // on the immutable descriptor path so compiling universe spawn families
        // cannot deep-clone every full ore dungeon on a player's first undock.
        const template = dungeonAuthority().getTemplateSelectionDescriptorByID(
          catalogEntry.templateID,
        );
        if (!template) {
          errors.push({
            code: "template_not_found",
            family: catalogFamily,
            tier,
            sourceDungeonID,
            templateID: catalogEntry.templateID,
          });
          continue;
        }
        if (dungeonAuthority().isBannedDungeonTemplateRecord(template)) {
          errors.push({ code: "template_is_banned", family: catalogFamily, tier, sourceDungeonID, templateID: catalogEntry.templateID });
        }
        if (String(template.templateID || "") !== catalogEntry.templateID) {
          errors.push({
            code: "template_id_mismatch",
            family: catalogFamily,
            tier,
            sourceDungeonID,
            expected: catalogEntry.templateID,
            actual: String(template.templateID || ""),
          });
        }
        if (resolveTemplateSourceDungeonID(template) !== sourceDungeonID) {
          errors.push({
            code: "template_source_dungeon_id_mismatch",
            family: catalogFamily,
            tier,
            sourceDungeonID,
            actual: resolveTemplateSourceDungeonID(template),
          });
        }
        if (String(template.resolvedName || "") !== catalogEntry.expectedName) {
          errors.push({
            code: "template_name_mismatch",
            family: catalogFamily,
            tier,
            sourceDungeonID,
            expected: catalogEntry.expectedName,
            actual: String(template.resolvedName || ""),
          });
        }
        if (String(template.siteFamily || "").trim().toLowerCase() !== "ore") {
          errors.push({ code: "template_family_mismatch", family: catalogFamily, tier, sourceDungeonID, actual: String(template.siteFamily || "") });
        }
        if (String(template.siteKind || "").trim().toLowerCase() !== "anomaly") {
          errors.push({ code: "template_kind_mismatch", family: catalogFamily, tier, sourceDungeonID, actual: String(template.siteKind || "") });
        }
      }
    }
  }

  const tiers = eligibleTiers(family);
  const poolSizes = Object.fromEntries(
    tiers.map((tier) => [tier, (catalogForFamily(family)[tier] || []).length]),
  );
  const minimumPoolSize = tiers.length ? Math.min(...Object.values(poolSizes)) : 0;
  if (!tiers.length) {
    errors.push({ code: "unknown_strict_security_family", family });
  }
  if (options.configuredCount !== undefined && options.configuredCount !== null) {
    const configuredCount = Number(options.configuredCount);
    if (!Number.isInteger(configuredCount) || configuredCount < 0) {
      errors.push({
        code: "invalid_configured_count",
        configuredCount: options.configuredCount,
      });
    } else if (configuredCount > minimumPoolSize) {
      errors.push({
        code: "configured_count_exceeds_minimum_pool",
        family,
        configuredCount,
        minimumPoolSize,
      });
    }
  }

  if (LAST_VALIDATED_SDE_BUILD < AUTHORED_FOR_CLIENT_BUILD) {
    warnings.push({
      code: "validated_sde_build_older_than_authored_client_build",
      authoredForClientBuild: AUTHORED_FOR_CLIENT_BUILD,
      lastValidatedSdeBuild: LAST_VALIDATED_SDE_BUILD,
    });
  }

  // Only the requested family's catalog decides validity; the other family may be absent
  // (its content pack not installed) without blocking this one.
  const relevantErrors = errors.filter((error) => !error.family || error.family === family);
  return {
    valid: relevantErrors.length <= 0,
    family,
    authorityVersion: AUTHORITY_VERSION,
    authoredForClientBuild: AUTHORED_FOR_CLIENT_BUILD,
    lastValidatedSdeBuild: LAST_VALIDATED_SDE_BUILD,
    eligibleTiers: [...tiers],
    poolSizes,
    minimumPoolSize,
    sourceDungeonCount: identitiesByFamily.get(family) ? identitiesByFamily.get(family).size : 0,
    errors: relevantErrors,
    otherFamilyErrors: errors.filter((error) => error.family && error.family !== family),
    warnings,
  };
}

function assertAuthority(options = {}) {
  const result = validateAuthority(options);
  if (result.valid) {
    return result;
  }
  const error = new Error(
    `ORE_ANOMALY_SECURITY_AUTHORITY_INVALID: ${JSON.stringify(result.errors)}`,
  );
  error.code = "ORE_ANOMALY_SECURITY_AUTHORITY_INVALID";
  error.validation = result;
  throw error;
}

function getDescriptor() {
  return cloneValue({
    authorityVersion: AUTHORITY_VERSION,
    authoredForClientBuild: AUTHORED_FOR_CLIENT_BUILD,
    lastValidatedSdeBuild: LAST_VALIDATED_SDE_BUILD,
    lowsecResourcePolicyVersion: lowsecResourcePolicy.POLICY_VERSION,
    inputs: ["solarSystemID", "securityStatus", "lowsecCorridorMembership"],
    requiresSovereignty: false,
    securityTiers: SECURITY_TIER,
    families: Object.keys(CATALOG_BY_FAMILY),
    eligibleTiers: ELIGIBLE_TIERS,
    eligibleTiersByFamily: Object.fromEntries(Object.keys(CATALOG_BY_FAMILY).map((name) => [name, eligibleTiers(name)])),
    sourceRefs: SOURCE_REFS,
    catalogs: CATALOG_BY_TIER,
    catalogsByFamily: CATALOG_BY_FAMILY,
  });
}

function setDependenciesForTests(overrides = null) {
  for (const key of Object.keys(deps)) {
    deps[key] = overrides && overrides[key] !== undefined ? overrides[key] : null;
  }
}

// ---- hooks in stock's dungeon files ----
const { CURSE_REGION_ID } = require("./curseMiningSites");

// Curse: LU's sites (curseMiningSites.js) replace stock's ore anomalies, they never add to them.
const replacesOreIn = (family, systemID) => ON && family === ORE_FAMILY &&
  Number(worldData().getSolarSystemByID(systemID)?.regionID) === CURSE_REGION_ID;

const answersFor = family => ON ? isStrictSecurityFamily(family) : family === ORE_FAMILY;

module.exports = {
  ON,
  insteadOf: stock => ON ? module.exports : stock,
  answersFor,
  // The site plan asks this one question; EveJS's gas in 3 of 4 systems is left out here too (evejsGasShare.js).
  replacesOreIn: (family, systemID) => replacesOreIn(family, systemID) || require("./evejsGasShare").leavesOut(family, systemID),
  AUTHORITY_VERSION,
  AUTHORED_FOR_CLIENT_BUILD,
  LAST_VALIDATED_SDE_BUILD,
  MOON_FAMILY,
  ORE_FAMILY,
  SECURITY_TIER,
  SOURCE_REFS,
  allocateTemplatesForSystem,
  countEligibleTemplatesForSystem,
  assertAuthority,
  eligibleTiers,
  getDescriptor,
  isEligibleSecurityTier,
  isStrictSecurityFamily,
  isTemplateAllowedInSystem,
  isTemplateAllowedInTier,
  listAllowedSourceDungeonIDs,
  listAllowedTemplateIDs,
  listCatalogEntries,
  listEligibleTemplatesForSystem,
  listEligibleTemplatesForTier,
  resolveSecurityTier,
  resolveSecurityTierForSystemID,
  resolveTemplateIdentity,
  resolveTemplateSourceDungeonID,
  validateAuthority,
  _testing: {
    CATALOG_BY_FAMILY,
    CATALOG_BY_TIER,
    ELIGIBLE_TIERS,
    isWormholeSystemID,
    setDependenciesForTests,
    toFiniteNumber,
  },
};
