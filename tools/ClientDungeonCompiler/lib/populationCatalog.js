"use strict";

// Private, reviewed population catalogs can replace the reconstructed ship
// counts in a client dungeon overlay. The catalog data itself intentionally
// lives outside this repository; this module defines and validates the input
// contract used by the compiler.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const POPULATION_CATALOG_SCHEMA = "evejs.combat-anomaly-populations.v1";
const POPULATION_CATALOG_FAMILY = "combat_anomaly";
const POPULATION_RESEARCH_STATUSES = Object.freeze([
  "corroborated",
  "single_source",
  "conflicted",
  "fallback_reconstructed",
]);
const POPULATION_HULL_CLASSES = Object.freeze([
  "frigate",
  "destroyer",
  "cruiser",
  "battlecruiser",
  "battleship",
]);
const OPTIONAL_GROUP_HULL_CLASSES = Object.freeze([
  ...POPULATION_HULL_CLASSES,
  "dreadnought",
  "titan",
]);
const OPTIONAL_GROUP_ROLES = Object.freeze(["commander", "capital"]);
const CAPITAL_HULL_CLASSES = Object.freeze(["dreadnought", "titan"]);
const OPTIONAL_RUNTIME_TRIGGERS = Object.freeze(["on_load", "wave_cleared"]);
const MAX_RESEARCHED_COUNT = 100;
// The dungeon runtime rejects an explicit encounter above this entry count.
const MAX_RUNTIME_SPAWN_ENTRIES = 96;
const WAVE_POSITIONS = Object.freeze(["initial", "wave", "final"]);
const SHA256_FINGERPRINT_PATTERN = /^sha256:[a-f0-9]{64}$/;
const ANCHOR_KEY_PATTERN = /^client-entity:\d+:\d+$/;
const ALLOWED_KEYS = Object.freeze({
  root: Object.freeze([
    "schema", "catalogID", "catalogVersion", "family", "clientBuild",
    "sources", "observations", "resolutions", "bindings",
  ]),
  source: Object.freeze([
    "id", "title", "url", "retrievedAt", "sourceClass", "sourceLastEdited", "layoutVariant",
  ]),
  observation: Object.freeze([
    "id", "sourceRef", "siteName", "layoutVariant", "waves", "optionalGroups",
  ]),
  wave: Object.freeze(["key", "label", "position", "hulls", "sourceRefs"]),
  optionalGroup: Object.freeze([
    "key", "label", "role", "hullClass", "occurrences", "probability", "sourceRefs",
    "runtimeTrigger", "prerequisiteWaveKey",
  ]),
  resolution: Object.freeze([
    "id", "siteName", "layoutVariant", "status", "sourceRefs", "observationRefs", "adjudicationNote",
    "waves", "optionalGroups",
  ]),
  binding: Object.freeze([
    "sourceDungeonID", "resolutionID", "expectedName", "expectedSiteVariant",
    "layoutFingerprint", "waveAnchors", "optionalGroupAnchors",
  ]),
  countRange: Object.freeze(["min", "max"]),
});

class PopulationCatalogValidationError extends Error {
  constructor(errors, catalogPath = null) {
    const prefix = catalogPath
      ? `Population catalog ${catalogPath} is invalid`
      : "Population catalog is invalid";
    super(`${prefix}: ${errors.join("; ")}`);
    this.name = "PopulationCatalogValidationError";
    this.catalogPath = catalogPath;
    this.errors = [...errors];
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalize(value[key])]),
  );
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function sha256Canonical(value) {
  return crypto.createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function pushRequiredString(errors, value, location) {
  if (typeof value !== "string" || value.trim() === "") {
    errors.push(`${location} must be a non-empty string`);
    return false;
  }
  return true;
}

function pushOptionalString(errors, value, location) {
  if (value != null && (typeof value !== "string" || value.trim() === "")) {
    errors.push(`${location} must be a non-empty string when present`);
    return false;
  }
  return true;
}

function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function pushAllowedKeys(errors, record, allowedKeys, location) {
  if (!isPlainObject(record)) {
    return;
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      errors.push(`${location}.${key} is not allowed by ${POPULATION_CATALOG_SCHEMA}`);
    }
  }
}

function pushUniqueIDs(errors, records, location) {
  const ids = new Set();
  records.forEach((record, index) => {
    const itemLocation = `${location}[${index}]`;
    if (!isPlainObject(record)) {
      errors.push(`${itemLocation} must be an object`);
      return;
    }
    if (!pushRequiredString(errors, record.id, `${itemLocation}.id`)) {
      return;
    }
    if (ids.has(record.id)) {
      errors.push(`${location} contains duplicate id ${record.id}`);
    }
    ids.add(record.id);
  });
  return ids;
}

function pushStringReferences(errors, references, knownIDs, location, options = {}) {
  if (!Array.isArray(references)) {
    errors.push(`${location} must be an array`);
    return;
  }
  if (options.allowEmpty !== true && references.length === 0) {
    errors.push(`${location} must not be empty`);
  }
  const seen = new Set();
  references.forEach((reference, index) => {
    if (typeof reference !== "string" || reference.trim() === "") {
      errors.push(`${location}[${index}] must be a non-empty string`);
      return;
    }
    if (seen.has(reference)) {
      errors.push(`${location} contains duplicate reference ${reference}`);
    }
    seen.add(reference);
    if (!knownIDs.has(reference)) {
      errors.push(`${location}[${index}] references unknown id ${reference}`);
    }
  });
}

function pushCountRange(errors, range, location) {
  if (!isPlainObject(range)) {
    errors.push(`${location} must be an object with integer min and max`);
    return;
  }
  pushAllowedKeys(errors, range, ALLOWED_KEYS.countRange, location);
  const minimum = range.min;
  const maximum = range.max;
  if (!Number.isInteger(minimum) || minimum < 0) {
    errors.push(`${location}.min must be a non-negative integer`);
  } else if (minimum > MAX_RESEARCHED_COUNT) {
    errors.push(`${location}.min must not exceed ${MAX_RESEARCHED_COUNT}`);
  }
  if (!Number.isInteger(maximum) || maximum < 0) {
    errors.push(`${location}.max must be a non-negative integer`);
  } else if (maximum > MAX_RESEARCHED_COUNT) {
    errors.push(`${location}.max must not exceed ${MAX_RESEARCHED_COUNT}`);
  }
  if (Number.isInteger(minimum) && Number.isInteger(maximum) && maximum < minimum) {
    errors.push(`${location}.max must be greater than or equal to min`);
  }
}

function pushHullRanges(errors, hulls, location) {
  if (!isPlainObject(hulls) || Object.keys(hulls).length === 0) {
    errors.push(`${location} must be a non-empty hull-count object`);
    return;
  }
  for (const [hullClass, range] of Object.entries(hulls)) {
    if (!POPULATION_HULL_CLASSES.includes(hullClass)) {
      errors.push(`${location} contains unsupported hull class ${hullClass}`);
      continue;
    }
    pushCountRange(errors, range, `${location}.${hullClass}`);
  }
}

function pushOptionalSourceReferences(errors, record, knownSourceIDs, location) {
  if (Object.prototype.hasOwnProperty.call(record, "sourceRefs")) {
    pushStringReferences(errors, record.sourceRefs, knownSourceIDs, `${location}.sourceRefs`, { allowEmpty: false });
  }
}

function pushWaveList(errors, waves, knownSourceIDs, location, options = {}) {
  if (!Array.isArray(waves) || waves.length === 0) {
    errors.push(`${location} must be a non-empty array`);
    return new Set();
  }
  const keys = new Set();
  waves.forEach((wave, index) => {
    const waveLocation = `${location}[${index}]`;
    if (!isPlainObject(wave)) {
      errors.push(`${waveLocation} must be an object`);
      return;
    }
    pushAllowedKeys(errors, wave, ALLOWED_KEYS.wave, waveLocation);
    if (pushRequiredString(errors, wave.key, `${waveLocation}.key`)) {
      if (keys.has(wave.key)) {
        errors.push(`${location} contains duplicate wave key ${wave.key}`);
      }
      keys.add(wave.key);
    }
    if (options.requirePosition === true && !WAVE_POSITIONS.includes(wave.position)) {
      errors.push(`${waveLocation}.position must be one of ${WAVE_POSITIONS.join(", ")}`);
    } else if (wave.position != null && !WAVE_POSITIONS.includes(wave.position)) {
      errors.push(`${waveLocation}.position must be one of ${WAVE_POSITIONS.join(", ")}`);
    }
    pushHullRanges(errors, wave.hulls, `${waveLocation}.hulls`);
    pushOptionalSourceReferences(errors, wave, knownSourceIDs, waveLocation);
  });
  return keys;
}

function pushOptionalGroups(errors, groups, knownSourceIDs, location, options = {}) {
  if (groups == null) {
    return new Set();
  }
  if (!Array.isArray(groups)) {
    errors.push(`${location} must be an array`);
    return new Set();
  }
  const keys = new Set();
  groups.forEach((group, index) => {
    const groupLocation = `${location}[${index}]`;
    if (!isPlainObject(group)) {
      errors.push(`${groupLocation} must be an object`);
      return;
    }
    pushAllowedKeys(errors, group, ALLOWED_KEYS.optionalGroup, groupLocation);
    if (pushRequiredString(errors, group.key, `${groupLocation}.key`)) {
      if (keys.has(group.key)) {
        errors.push(`${location} contains duplicate optional-group key ${group.key}`);
      }
      keys.add(group.key);
    }
    pushRequiredString(errors, group.role, `${groupLocation}.role`);
    if (!OPTIONAL_GROUP_ROLES.includes(group.role)) {
      errors.push(`${groupLocation}.role must be one of ${OPTIONAL_GROUP_ROLES.join(", ")}`);
    }
    if (!OPTIONAL_GROUP_HULL_CLASSES.includes(group.hullClass)) {
      errors.push(`${groupLocation}.hullClass must be one of ${OPTIONAL_GROUP_HULL_CLASSES.join(", ")}`);
    }
    if (group.role === "commander" && !POPULATION_HULL_CLASSES.includes(group.hullClass)) {
      errors.push(`${groupLocation}.role commander requires a subcapital hullClass`);
    }
    if (group.role === "capital" && !CAPITAL_HULL_CLASSES.includes(group.hullClass)) {
      errors.push(`${groupLocation}.role capital requires hullClass dreadnought or titan`);
    }
    pushCountRange(errors, group.occurrences, `${groupLocation}.occurrences`);
    if (!Object.prototype.hasOwnProperty.call(group, "probability") ||
        (group.probability !== null &&
          (!Number.isFinite(group.probability) || group.probability < 0 || group.probability > 1))) {
      errors.push(`${groupLocation}.probability must be null or a number from 0 through 1`);
    }
    if (group.runtimeTrigger != null && !OPTIONAL_RUNTIME_TRIGGERS.includes(group.runtimeTrigger)) {
      errors.push(
        `${groupLocation}.runtimeTrigger must be one of ${OPTIONAL_RUNTIME_TRIGGERS.join(", ")}`,
      );
    }
    if (options.requireRuntimeTrigger === true &&
        Number.isFinite(group.probability) && group.probability > 0 &&
        !OPTIONAL_RUNTIME_TRIGGERS.includes(group.runtimeTrigger)) {
      errors.push(`${groupLocation} with a positive probability requires an explicit runtimeTrigger`);
    }
    if (group.runtimeTrigger === "wave_cleared") {
      if (!pushRequiredString(errors, group.prerequisiteWaveKey, `${groupLocation}.prerequisiteWaveKey`) ||
          !(options.validPrerequisiteWaveKeys instanceof Set) ||
          !options.validPrerequisiteWaveKeys.has(group.prerequisiteWaveKey)) {
        if (typeof group.prerequisiteWaveKey === "string" && group.prerequisiteWaveKey.trim() !== "") {
          errors.push(`${groupLocation}.prerequisiteWaveKey must reference a regular researched wave`);
        }
      }
    } else if (Object.prototype.hasOwnProperty.call(group, "prerequisiteWaveKey")) {
      errors.push(`${groupLocation}.prerequisiteWaveKey is only allowed with runtimeTrigger wave_cleared`);
    }
    pushOptionalSourceReferences(errors, group, knownSourceIDs, groupLocation);
  });
  return keys;
}

function pushAnchorBindings(errors, bindings, knownKeys, location, usedAnchorKeys) {
  if (bindings == null) {
    return;
  }
  if (!isPlainObject(bindings)) {
    errors.push(`${location} must be an object keyed by researched group key`);
    return;
  }
  for (const [groupKey, anchorKeys] of Object.entries(bindings)) {
    if (!knownKeys.has(groupKey)) {
      errors.push(`${location}.${groupKey} references an unknown researched group key`);
    }
    if (!Array.isArray(anchorKeys) || anchorKeys.length === 0) {
      errors.push(`${location}.${groupKey} must be a non-empty array of client anchor keys`);
      continue;
    }
    const localKeys = new Set();
    anchorKeys.forEach((anchorKey, index) => {
      if (typeof anchorKey !== "string" || !ANCHOR_KEY_PATTERN.test(anchorKey)) {
        errors.push(`${location}.${groupKey}[${index}] must match ${ANCHOR_KEY_PATTERN}`);
        return;
      }
      if (localKeys.has(anchorKey)) {
        errors.push(`${location}.${groupKey} contains duplicate anchor ${anchorKey}`);
      }
      localKeys.add(anchorKey);
      if (usedAnchorKeys.has(anchorKey)) {
        errors.push(`${location}.${groupKey} reuses anchor ${anchorKey}`);
      }
      usedAnchorKeys.add(anchorKey);
    });
  }
}

function waveKeys(waves) {
  return Array.isArray(waves)
    ? waves.map((wave) => isPlainObject(wave) ? wave.key : null)
    : [];
}

function sameArray(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameStringSet(left, right) {
  const leftValues = [...new Set(left)].sort();
  const rightValues = [...new Set(right)].sort();
  return sameArray(leftValues, rightValues);
}

function hasValidCountRange(range) {
  return isPlainObject(range) &&
    Number.isInteger(range.min) && range.min >= 0 &&
    Number.isInteger(range.max) && range.max >= range.min;
}

// A hull omitted by one source means that source observed zero of that hull.
// This preserves disagreements as a min/max envelope instead of averaging or
// silently choosing one source over another.
function buildHullEnvelope(observations, waveIndex) {
  const observedHulls = new Set();
  for (const observation of observations) {
    const wave = Array.isArray(observation.waves) ? observation.waves[waveIndex] : null;
    for (const hullClass of Object.keys(isPlainObject(wave && wave.hulls) ? wave.hulls : {})) {
      if (POPULATION_HULL_CLASSES.includes(hullClass)) {
        observedHulls.add(hullClass);
      }
    }
  }
  const envelope = {};
  for (const hullClass of [...observedHulls].sort()) {
    const ranges = observations.map((observation) => {
      const wave = Array.isArray(observation.waves) ? observation.waves[waveIndex] : null;
      const range = isPlainObject(wave && wave.hulls) ? wave.hulls[hullClass] : null;
      return range == null ? { min: 0, max: 0 } : range;
    });
    if (!ranges.every(hasValidCountRange)) {
      return null;
    }
    envelope[hullClass] = {
      min: Math.min(...ranges.map((range) => range.min)),
      max: Math.max(...ranges.map((range) => range.max)),
    };
  }
  return envelope;
}

function equalHullRanges(actual, expected) {
  if (!isPlainObject(actual) || !isPlainObject(expected)) {
    return false;
  }
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  return sameArray(actualKeys, expectedKeys) && expectedKeys.every((hullClass) => (
    hasValidCountRange(actual[hullClass]) &&
    actual[hullClass].min === expected[hullClass].min &&
    actual[hullClass].max === expected[hullClass].max
  ));
}

function validateOptionalGroupEnvelope(errors, resolution, observations, location) {
  const observedByKey = observations.map((observation) => new Map(
    (Array.isArray(observation.optionalGroups) ? observation.optionalGroups : [])
      .filter(isPlainObject)
      .map((group) => [group.key, group]),
  ));
  const unionKeys = new Set(observedByKey.flatMap((groups) => [...groups.keys()]));
  const resolvedGroups = new Map(
    (Array.isArray(resolution.optionalGroups) ? resolution.optionalGroups : [])
      .filter(isPlainObject)
      .map((group) => [group.key, group]),
  );
  for (const key of unionKeys) {
    if (!resolvedGroups.has(key)) {
      errors.push(`${location}.optionalGroups is missing observed optional group ${key}`);
    }
  }
  for (const key of resolvedGroups.keys()) {
    if (!unionKeys.has(key)) {
      errors.push(`${location}.optionalGroups contains unobserved optional group ${key}`);
    }
  }

  for (const key of unionKeys) {
    const present = observedByKey.map((groups) => groups.get(key)).filter(Boolean);
    const observingSourceRefs = observations
      .filter((observation, index) => observedByKey[index].has(key))
      .map((observation) => observation.sourceRef);
    const resolved = resolvedGroups.get(key);
    if (!resolved || present.length === 0) {
      continue;
    }
    const roles = new Set(present.map((group) => group.role));
    const hullClasses = new Set(present.map((group) => group.hullClass));
    if (roles.size !== 1 || hullClasses.size !== 1) {
      errors.push(`${location}.optionalGroups.${key} has conflicting observed role or hullClass`);
      continue;
    }
    const expectedRole = present[0].role;
    const expectedHullClass = present[0].hullClass;
    if (resolved.role !== expectedRole || resolved.hullClass !== expectedHullClass) {
      errors.push(
        `${location}.optionalGroups.${key} must use observed role ${expectedRole} and hullClass ${expectedHullClass}`,
      );
    }
    if (Array.isArray(resolved.sourceRefs) &&
        !sameStringSet(resolved.sourceRefs, observingSourceRefs)) {
      errors.push(
        `${location}.optionalGroups.${key}.sourceRefs must equal observing authority sourceRefs ` +
        `[${[...new Set(observingSourceRefs)].sort().join(", ")}]`,
      );
    }

    const occurrenceRanges = observedByKey.map((groups) => {
      const group = groups.get(key);
      return group ? group.occurrences : { min: 0, max: 0 };
    });
    if (occurrenceRanges.every(hasValidCountRange)) {
      const expectedOccurrences = {
        min: Math.min(...occurrenceRanges.map((range) => range.min)),
        max: Math.max(...occurrenceRanges.map((range) => range.max)),
      };
      if (!hasValidCountRange(resolved.occurrences) ||
          resolved.occurrences.min !== expectedOccurrences.min ||
          resolved.occurrences.max !== expectedOccurrences.max) {
        errors.push(
          `${location}.optionalGroups.${key}.occurrences must equal authoritative envelope ` +
          `${expectedOccurrences.min}-${expectedOccurrences.max}`,
        );
      }
    }

    const everySourceObservedGroup = present.length === observations.length;
    const probabilities = present.map((group) => group.probability);
    const everyProbabilityKnown = everySourceObservedGroup &&
      probabilities.every((probability) => Number.isFinite(probability));
    const sharedProbability = everyProbabilityKnown &&
      probabilities.every((probability) => probability === probabilities[0])
      ? probabilities[0]
      : null;
    if (resolved.probability !== sharedProbability) {
      errors.push(
        `${location}.optionalGroups.${key}.probability must be ` +
        `${sharedProbability == null ? "null because authority sources do not agree on a known probability" : sharedProbability}`,
      );
    }
  }
}

function validateResolutionAuthority(errors, resolution, observationsByID, location) {
  if (!isPlainObject(resolution)) {
    return;
  }
  const authoritySourceRefs = Array.isArray(resolution.sourceRefs)
    ? resolution.sourceRefs.filter((sourceRef) => typeof sourceRef === "string")
    : [];
  if (resolution.status === "single_source" && authoritySourceRefs.length !== 1) {
    errors.push(`${location}.status single_source requires exactly one authority source`);
  }
  if (resolution.status === "corroborated" && authoritySourceRefs.length < 2) {
    errors.push(`${location}.status corroborated requires at least two authority sources`);
  }

  const authoritySourceSet = new Set(authoritySourceRefs);
  const referencedObservations = (Array.isArray(resolution.observationRefs) ? resolution.observationRefs : [])
    .map((observationRef) => observationsByID.get(observationRef))
    .filter(Boolean);
  const hasDissentingObservation = referencedObservations
    .some((observation) => !authoritySourceSet.has(observation.sourceRef));
  if (hasDissentingObservation &&
      (typeof resolution.adjudicationNote !== "string" || resolution.adjudicationNote.trim() === "")) {
    errors.push(`${location}.adjudicationNote is required when observationRefs include dissenting sources`);
  }
  // Referenced observations from sources outside sourceRefs are retained as
  // dissenting evidence, but do not affect the reviewed resolution envelope.
  const authoritativeObservations = referencedObservations
    .filter((observation) => authoritySourceSet.has(observation.sourceRef));
  for (const sourceRef of authoritySourceSet) {
    if (!authoritativeObservations.some((observation) => observation.sourceRef === sourceRef)) {
      errors.push(`${location}.observationRefs has no authoritative observation for source ${sourceRef}`);
    }
  }
  if (authoritativeObservations.length === 0) {
    return;
  }

  const resolutionVariant = resolution.layoutVariant == null ? null : resolution.layoutVariant;
  const expectedWaveKeys = waveKeys(resolution.waves);
  let identitiesAndOrderMatch = true;
  for (const observation of authoritativeObservations) {
    const observationVariant = observation.layoutVariant == null ? null : observation.layoutVariant;
    if (observation.siteName !== resolution.siteName || observationVariant !== resolutionVariant) {
      errors.push(
        `${location} authoritative observation ${observation.id} site/layout identity does not match the resolution`,
      );
      identitiesAndOrderMatch = false;
    }
    const observedWaveKeys = waveKeys(observation.waves);
    if (!sameArray(observedWaveKeys, expectedWaveKeys)) {
      errors.push(
        `${location} authoritative observation ${observation.id} wave key order must match ` +
        `[${expectedWaveKeys.join(", ")}]`,
      );
      identitiesAndOrderMatch = false;
    }
  }
  if (!identitiesAndOrderMatch || !Array.isArray(resolution.waves)) {
    return;
  }

  resolution.waves.forEach((wave, waveIndex) => {
    if (!isPlainObject(wave)) return;
    if (Array.isArray(wave.sourceRefs) && !sameStringSet(wave.sourceRefs, authoritySourceRefs)) {
      errors.push(
        `${location}.waves[${waveIndex}].sourceRefs must equal authority sourceRefs ` +
        `[${[...authoritySourceSet].sort().join(", ")}]`,
      );
    }
    const envelope = buildHullEnvelope(authoritativeObservations, waveIndex);
    if (envelope && !equalHullRanges(wave.hulls, envelope)) {
      errors.push(
        `${location}.waves[${waveIndex}].hulls must equal authoritative envelope ${canonicalJson(envelope)}`,
      );
    }
  });
  validateOptionalGroupEnvelope(errors, resolution, authoritativeObservations, location);
}

function validateRuntimeSpawnCaps(errors, resolution, location) {
  if (!isPlainObject(resolution)) {
    return;
  }
  (Array.isArray(resolution.waves) ? resolution.waves : []).forEach((wave, waveIndex) => {
    if (!isPlainObject(wave) || !isPlainObject(wave.hulls)) return;
    const ranges = Object.values(wave.hulls);
    if (!ranges.every(hasValidCountRange)) return;
    const materializedMinimum = ranges.reduce((sum, range) => sum + range.min, 0);
    if (materializedMinimum > MAX_RUNTIME_SPAWN_ENTRIES) {
      errors.push(
        `${location}.waves[${waveIndex}] materialized minimum ${materializedMinimum} exceeds runtime ` +
        `spawn-entry cap ${MAX_RUNTIME_SPAWN_ENTRIES}`,
      );
    }
  });
  (Array.isArray(resolution.optionalGroups) ? resolution.optionalGroups : []).forEach((group, groupIndex) => {
    if (!isPlainObject(group) || !hasValidCountRange(group.occurrences)) return;
    const enabled = Number.isFinite(group.probability) && group.probability > 0 &&
      OPTIONAL_RUNTIME_TRIGGERS.includes(group.runtimeTrigger);
    if (enabled && group.occurrences.max > MAX_RUNTIME_SPAWN_ENTRIES) {
      errors.push(
        `${location}.optionalGroups[${groupIndex}] enabled maximum ${group.occurrences.max} exceeds runtime ` +
        `spawn-entry cap ${MAX_RUNTIME_SPAWN_ENTRIES}`,
      );
    }
  });
}

function validatePopulationCatalog(catalog, options = {}) {
  const errors = [];
  if (!isPlainObject(catalog)) {
    return { valid: false, errors: ["catalog must be an object"] };
  }
  pushAllowedKeys(errors, catalog, ALLOWED_KEYS.root, "catalog");
  if (catalog.schema !== POPULATION_CATALOG_SCHEMA) {
    errors.push(`schema must be ${POPULATION_CATALOG_SCHEMA}`);
  }
  pushRequiredString(errors, catalog.catalogID, "catalogID");
  pushRequiredString(errors, catalog.catalogVersion, "catalogVersion");
  if (options.expectedFamily == null && catalog.family !== POPULATION_CATALOG_FAMILY) {
    errors.push(`family must be ${POPULATION_CATALOG_FAMILY}`);
  }
  if (!Number.isInteger(catalog.clientBuild) || catalog.clientBuild <= 0) {
    errors.push("clientBuild must be a positive integer");
  }
  if (options.expectedFamily != null && catalog.family !== options.expectedFamily) {
    errors.push(`family ${catalog.family} does not match expected family ${options.expectedFamily}`);
  }
  if (options.expectedClientBuild != null && catalog.clientBuild !== options.expectedClientBuild) {
    errors.push(`clientBuild ${catalog.clientBuild} does not match expected client build ${options.expectedClientBuild}`);
  }

  const collections = {};
  for (const key of ["sources", "observations", "resolutions", "bindings"]) {
    if (!Array.isArray(catalog[key])) {
      errors.push(`${key} must be an array`);
      collections[key] = [];
    } else {
      collections[key] = catalog[key];
    }
  }

  const sourceIDs = pushUniqueIDs(errors, collections.sources, "sources");
  collections.sources.forEach((source, index) => {
    if (!isPlainObject(source)) return;
    const sourceLocation = `sources[${index}]`;
    pushAllowedKeys(errors, source, ALLOWED_KEYS.source, sourceLocation);
    pushRequiredString(errors, source.title, `${sourceLocation}.title`);
    if (!Object.prototype.hasOwnProperty.call(source, "retrievedAt") || !isIsoDate(source.retrievedAt)) {
      errors.push(`${sourceLocation}.retrievedAt must be an ISO date (YYYY-MM-DD)`);
    }
    if (pushRequiredString(errors, source.url, `${sourceLocation}.url`)) {
      try {
        const parsed = new URL(source.url);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          errors.push(`${sourceLocation}.url must use http or https`);
        }
      } catch {
        errors.push(`${sourceLocation}.url must be a valid URL`);
      }
    }
    pushOptionalString(errors, source.sourceClass, `${sourceLocation}.sourceClass`);
    if (source.sourceLastEdited != null && !isIsoDate(source.sourceLastEdited)) {
      errors.push(`${sourceLocation}.sourceLastEdited must be an ISO date (YYYY-MM-DD)`);
    }
    pushOptionalString(errors, source.layoutVariant, `${sourceLocation}.layoutVariant`);
  });

  const observationIDs = pushUniqueIDs(errors, collections.observations, "observations");
  collections.observations.forEach((observation, index) => {
    if (!isPlainObject(observation)) return;
    const observationLocation = `observations[${index}]`;
    pushAllowedKeys(errors, observation, ALLOWED_KEYS.observation, observationLocation);
    if (!pushRequiredString(errors, observation.sourceRef, `${observationLocation}.sourceRef`) ||
        !sourceIDs.has(observation.sourceRef)) {
      if (typeof observation.sourceRef === "string" && observation.sourceRef.trim() !== "") {
        errors.push(`${observationLocation}.sourceRef references unknown source ${observation.sourceRef}`);
      }
    }
    pushRequiredString(errors, observation.siteName, `${observationLocation}.siteName`);
    pushOptionalString(errors, observation.layoutVariant, `${observationLocation}.layoutVariant`);
    const observationWaveKeys = pushWaveList(
      errors,
      observation.waves,
      sourceIDs,
      `${observationLocation}.waves`,
    );
    pushOptionalGroups(
      errors,
      observation.optionalGroups,
      sourceIDs,
      `${observationLocation}.optionalGroups`,
      { validPrerequisiteWaveKeys: observationWaveKeys },
    );
    for (const [nestedName, records] of [
      ["waves", observation.waves],
      ["optionalGroups", observation.optionalGroups],
    ]) {
      (Array.isArray(records) ? records : []).forEach((record, nestedIndex) => {
        if (isPlainObject(record) && Array.isArray(record.sourceRefs) &&
            !sameStringSet(record.sourceRefs, [observation.sourceRef])) {
          errors.push(
            `${observationLocation}.${nestedName}[${nestedIndex}].sourceRefs must cite only ` +
            `observation source ${observation.sourceRef}`,
          );
        }
      });
    }
  });

  const resolutionIDs = pushUniqueIDs(errors, collections.resolutions, "resolutions");
  const observationsByID = new Map(
    collections.observations
      .filter((observation) => isPlainObject(observation) && typeof observation.id === "string")
      .map((observation) => [observation.id, observation]),
  );
  const resolutionShapeByID = new Map();
  collections.resolutions.forEach((resolution, index) => {
    if (!isPlainObject(resolution)) return;
    const resolutionLocation = `resolutions[${index}]`;
    pushAllowedKeys(errors, resolution, ALLOWED_KEYS.resolution, resolutionLocation);
    if (!POPULATION_RESEARCH_STATUSES.includes(resolution.status)) {
      errors.push(`${resolutionLocation}.status must be one of ${POPULATION_RESEARCH_STATUSES.join(", ")}`);
    }
    pushRequiredString(errors, resolution.siteName, `${resolutionLocation}.siteName`);
    pushOptionalString(errors, resolution.layoutVariant, `${resolutionLocation}.layoutVariant`);
    pushOptionalString(errors, resolution.adjudicationNote, `${resolutionLocation}.adjudicationNote`);
    pushStringReferences(errors, resolution.sourceRefs, sourceIDs, `${resolutionLocation}.sourceRefs`);
    pushStringReferences(errors, resolution.observationRefs, observationIDs, `${resolutionLocation}.observationRefs`);
    const waveKeys = pushWaveList(
      errors,
      resolution.waves,
      sourceIDs,
      `${resolutionLocation}.waves`,
      { requirePosition: true },
    );
    const optionalGroupKeys = pushOptionalGroups(
      errors,
      resolution.optionalGroups,
      sourceIDs,
      `${resolutionLocation}.optionalGroups`,
      { requireRuntimeTrigger: true, validPrerequisiteWaveKeys: waveKeys },
    );
    if (Array.isArray(resolution.waves)) {
      resolution.waves.forEach((wave, waveIndex) => {
        if (!isPlainObject(wave)) return;
        const expectedPosition = waveIndex === 0
          ? "initial"
          : waveIndex === resolution.waves.length - 1 ? "final" : "wave";
        if (wave.position !== expectedPosition) {
          errors.push(`${resolutionLocation}.waves[${waveIndex}].position must be ${expectedPosition}`);
        }
      });
    }
    for (const key of optionalGroupKeys) {
      if (waveKeys.has(key)) {
        errors.push(`${resolutionLocation} reuses key ${key} for a wave and optional group`);
      }
    }
    validateResolutionAuthority(errors, resolution, observationsByID, resolutionLocation);
    validateRuntimeSpawnCaps(errors, resolution, resolutionLocation);
    if (typeof resolution.id === "string") {
      resolutionShapeByID.set(resolution.id, { resolution, waveKeys, optionalGroupKeys });
    }
  });

  const dungeonIDs = new Set();
  collections.bindings.forEach((binding, index) => {
    const bindingLocation = `bindings[${index}]`;
    if (!isPlainObject(binding)) return;
    pushAllowedKeys(errors, binding, ALLOWED_KEYS.binding, bindingLocation);
    if (!Number.isInteger(binding.sourceDungeonID) || binding.sourceDungeonID <= 0) {
      errors.push(`${bindingLocation}.sourceDungeonID must be a positive integer`);
    } else if (dungeonIDs.has(binding.sourceDungeonID)) {
      errors.push(`bindings contains duplicate sourceDungeonID ${binding.sourceDungeonID}`);
    } else {
      dungeonIDs.add(binding.sourceDungeonID);
    }
    if (!pushRequiredString(errors, binding.resolutionID, `${bindingLocation}.resolutionID`) ||
        !resolutionIDs.has(binding.resolutionID)) {
      if (typeof binding.resolutionID === "string" && binding.resolutionID.trim() !== "") {
        errors.push(`${bindingLocation}.resolutionID references unknown resolution ${binding.resolutionID}`);
      }
    }
    if (typeof binding.layoutFingerprint !== "string" ||
        !SHA256_FINGERPRINT_PATTERN.test(binding.layoutFingerprint)) {
      errors.push(`${bindingLocation}.layoutFingerprint must match ${SHA256_FINGERPRINT_PATTERN}`);
    }
    pushRequiredString(errors, binding.expectedName, `${bindingLocation}.expectedName`);
    pushRequiredString(errors, binding.expectedSiteVariant, `${bindingLocation}.expectedSiteVariant`);
    const shape = resolutionShapeByID.get(binding.resolutionID) || {
      resolution: null,
      waveKeys: new Set(),
      optionalGroupKeys: new Set(),
    };
    if (shape.resolution) {
      if (binding.expectedName !== shape.resolution.siteName) {
        errors.push(
          `${bindingLocation}.expectedName ${binding.expectedName} does not match resolution siteName ` +
          `${shape.resolution.siteName}`,
        );
      }
      if (["conflicted", "fallback_reconstructed"].includes(shape.resolution.status)) {
        errors.push(
          `${bindingLocation} cannot bind ${shape.resolution.status} resolution ${binding.resolutionID}`,
        );
      }
    }
    const usedAnchorKeys = new Set();
    pushAnchorBindings(
      errors,
      binding.waveAnchors,
      shape.waveKeys,
      `${bindingLocation}.waveAnchors`,
      usedAnchorKeys,
    );
    pushAnchorBindings(
      errors,
      binding.optionalGroupAnchors,
      shape.optionalGroupKeys,
      `${bindingLocation}.optionalGroupAnchors`,
      usedAnchorKeys,
    );
  });

  return { valid: errors.length === 0, errors };
}

function assertValidPopulationCatalog(catalog, options = {}, catalogPath = null) {
  const result = validatePopulationCatalog(catalog, options);
  if (!result.valid) {
    throw new PopulationCatalogValidationError(result.errors, catalogPath);
  }
  return catalog;
}

function loadPopulationCatalog(catalogPath, options = {}) {
  const resolvedPath = path.resolve(String(catalogPath || ""));
  if (!catalogPath || !fs.existsSync(resolvedPath)) {
    throw new Error(`Population catalog does not exist: ${resolvedPath}`);
  }
  if (!fs.statSync(resolvedPath).isFile()) {
    throw new Error(`Population catalog is not a file: ${resolvedPath}`);
  }
  const bytes = fs.readFileSync(resolvedPath);
  let catalog;
  try {
    catalog = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`Population catalog ${resolvedPath} is not valid JSON: ${error.message}`);
  }
  assertValidPopulationCatalog(catalog, options, resolvedPath);

  const sourcesByID = new Map(catalog.sources.map((source) => [source.id, source]));
  const observationsByID = new Map(catalog.observations.map((observation) => [observation.id, observation]));
  const resolutionsByID = new Map(catalog.resolutions.map((resolution) => [resolution.id, resolution]));
  const bindingsByDungeonID = new Map(catalog.bindings.map((binding) => [binding.sourceDungeonID, binding]));
  const canonicalSha256 = sha256Canonical(catalog);
  return {
    catalog,
    catalogPath: resolvedPath,
    bytes: bytes.length,
    // Canonical content hash is stable across whitespace and object-key order.
    sha256: canonicalSha256,
    canonicalSha256,
    fileSha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    sourcesByID,
    observationsByID,
    resolutionsByID,
    bindingsByDungeonID,
    resolve(sourceDungeonID) {
      const binding = bindingsByDungeonID.get(Number(sourceDungeonID));
      if (!binding) {
        return null;
      }
      return {
        binding,
        resolution: resolutionsByID.get(binding.resolutionID),
      };
    },
  };
}

module.exports = {
  ALLOWED_KEYS,
  ANCHOR_KEY_PATTERN,
  CAPITAL_HULL_CLASSES,
  MAX_RESEARCHED_COUNT,
  MAX_RUNTIME_SPAWN_ENTRIES,
  OPTIONAL_GROUP_HULL_CLASSES,
  OPTIONAL_GROUP_ROLES,
  OPTIONAL_RUNTIME_TRIGGERS,
  POPULATION_CATALOG_FAMILY,
  POPULATION_CATALOG_SCHEMA,
  POPULATION_HULL_CLASSES,
  POPULATION_RESEARCH_STATUSES,
  PopulationCatalogValidationError,
  SHA256_FINGERPRINT_PATTERN,
  WAVE_POSITIONS,
  assertValidPopulationCatalog,
  canonicalJson,
  canonicalize,
  loadPopulationCatalog,
  sha256Canonical,
  validatePopulationCatalog,
};
