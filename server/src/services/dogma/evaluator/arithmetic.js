"use strict";

// The Dogma arithmetic kernel: attribute defaults, minimum/maximum bounds,
// operator order, stacking penalties and the output normalization. Every
// fitting, live-module and in-space calculation applies its modifier entries
// through applyModifierGroups, so a rule here is a rule everywhere.

const path = require("path");

const {
  toFiniteNumber,
} = require("../../../common/numbers");
const {
  TABLE,
  readStaticTable,
} = require(path.join(__dirname, "../../_shared/referenceData"));
const {
  normalizeDogmaFloat,
} = require(path.join(__dirname, "../../_shared/floatPrecision"));
const {
  DOGMA_OPERATION,
} = require(path.join(__dirname, "./operations"));

const DOGMA_OP_PRE_ASSIGNMENT = DOGMA_OPERATION.PRE_ASSIGNMENT;
const DOGMA_OP_PRE_MUL = DOGMA_OPERATION.PRE_MUL;
const DOGMA_OP_PRE_DIV = DOGMA_OPERATION.PRE_DIV;
const DOGMA_OP_POST_DIV = DOGMA_OPERATION.POST_DIV;
const DOGMA_OP_MOD_ADD = DOGMA_OPERATION.MOD_ADD;
const DOGMA_OP_MOD_SUB = DOGMA_OPERATION.MOD_SUB;
const DOGMA_OP_POST_MUL = DOGMA_OPERATION.POST_MUL;
const DOGMA_OP_POST_PERCENT = DOGMA_OPERATION.POST_PERCENT;
const DOGMA_OP_POST_ASSIGNMENT = DOGMA_OPERATION.POST_ASSIGNMENT;
const DOGMA_OP_POST_PERCENT_UNNERFED = DOGMA_OPERATION.POST_PERCENT_UNNERFED;
const STACKING_DENOMINATORS = Object.freeze(
  Array.from({ length: 8 }, (_, index) => Math.exp((index / 2.67) ** 2)),
);

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function getTypeDogmaRoot() {
  return readStaticTable(TABLE.TYPE_DOGMA) || {};
}

function getStackedMultiplierFactor(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return 1;
  }

  const factors = entries
    .map((entry) => (
      typeof entry === "number"
        ? toFiniteNumber(entry, NaN)
        : toFiniteNumber(entry && entry.factor, NaN)
    ))
    .filter((factor) => Number.isFinite(factor) && factor >= 0);
  if (factors.length === 0) {
    return 1;
  }

  const sortedFactors = [...factors].sort((left, right) => left - right);
  const splitPoint = sortedFactors.findIndex((factor) => factor > 1);
  const belowOrEqual = splitPoint === -1 ? sortedFactors : sortedFactors.slice(0, splitPoint);
  const above = splitPoint === -1 ? [] : sortedFactors.slice(splitPoint).reverse();
  let combined = 1;

  belowOrEqual.forEach((factor, index) => {
    const denominator = STACKING_DENOMINATORS[index];
    if (!denominator) {
      return;
    }
    combined *= ((factor - 1) * (1 / denominator)) + 1;
  });
  above.forEach((factor, index) => {
    const denominator = STACKING_DENOMINATORS[index];
    if (!denominator) {
      return;
    }
    combined *= ((factor - 1) * (1 / denominator)) + 1;
  });

  return combined;
}

let cachedDogmaAttributeDefaultValues = null;

function getDogmaAttributeDefaultValue(attributeID) {
  if (!cachedDogmaAttributeDefaultValues) {
    cachedDogmaAttributeDefaultValues = new Map();
    const typeDogmaRoot = readStaticTable(TABLE.TYPE_DOGMA) || {};
    const attributeTypesByID = typeDogmaRoot.attributeTypesByID || {};
    for (const [id, record] of Object.entries(attributeTypesByID)) {
      const defaultValue = Number(record && record.defaultValue);
      if (Number.isFinite(defaultValue)) {
        cachedDogmaAttributeDefaultValues.set(Number(id), defaultValue);
      }
    }
  }
  const defaultValue = cachedDogmaAttributeDefaultValues.get(toInt(attributeID, 0));
  return Number.isFinite(defaultValue) ? defaultValue : NaN;
}

// The base a modifier works from is the value the item declares — and when it
// declares none, the SDE's own defaultValue for that attribute. A type only
// lists attributes where it differs from the default, so "absent" means "the
// default", not "zero".
//
// Falling back to a per-operation constant instead meant a PostPercent onto an
// undeclared attribute computed from 0: Bastion's "-95% remote assistance
// impedance" landed on 0 rather than on 5% of the default of 1, and the module
// blocked remote electronic assistance outright instead of throttling it. The
// per-operation constant is kept only for attributes the SDE gives no default.
function resolveModifierBaseValue(currentValue, attributeID, operationFallback) {
  if (Number.isFinite(currentValue)) {
    return currentValue;
  }
  const defaultValue = getDogmaAttributeDefaultValue(attributeID);
  return Number.isFinite(defaultValue) ? defaultValue : operationFallback;
}

let cachedBoundedAttributeIDs = null;
function clampDogmaAttributes(attributes) {
  const definitions = getTypeDogmaRoot().attributeTypesByID || {};
  const resolving = new Set();
  const resolved = new Set();
  function bounded(id) {
    if (resolved.has(id) || resolving.has(id)) return attributes[id] ?? getDogmaAttributeDefaultValue(id);
    resolving.add(id);
    const definition = definitions[id] || {};
    let value = attributes[id] ?? getDogmaAttributeDefaultValue(id);
    if (definition.minAttributeID) value = Math.max(value, bounded(String(definition.minAttributeID)));
    if (definition.maxAttributeID) value = Math.min(value, bounded(String(definition.maxAttributeID)));
    if (Object.hasOwn(attributes, id)) attributes[id] = value;
    resolving.delete(id);
    resolved.add(id);
    return value;
  }
  cachedBoundedAttributeIDs ||= Object.keys(definitions).filter((id) =>
    definitions[id].minAttributeID || definitions[id].maxAttributeID);
  for (const id of cachedBoundedAttributeIDs) {
    if (Object.hasOwn(attributes, id)) bounded(id);
  }
  return attributes;
}

function applyModifierGroups(attributes, modifierEntries = []) {
  clampDogmaAttributes(attributes);
  const groups = new Map();
  const modifiedAttributeIDs = new Set();
  for (const modifierEntry of modifierEntries) {
    if (!modifierEntry) {
      continue;
    }
    const attributeID = toInt(modifierEntry.modifiedAttributeID, 0);
    const operation = toInt(modifierEntry.operation, 0);
    const value = toFiniteNumber(modifierEntry.value, NaN);
    if (attributeID <= 0 || !Number.isFinite(value)) {
      continue;
    }
    const key = `${attributeID}:${operation}`;
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(modifierEntry);
    modifiedAttributeIDs.add(attributeID);
  }

  const operationOrder = [
    DOGMA_OP_PRE_ASSIGNMENT,
    DOGMA_OP_PRE_MUL,
    // The client divides before addition too (dgmAssPreDiv, dogma/const.py).
    DOGMA_OP_PRE_DIV,
    DOGMA_OP_MOD_ADD,
    DOGMA_OP_MOD_SUB,
    DOGMA_OP_POST_MUL,
    DOGMA_OP_POST_PERCENT,
    DOGMA_OP_POST_DIV,
    DOGMA_OP_POST_PERCENT_UNNERFED,
    DOGMA_OP_POST_ASSIGNMENT,
  ];
  for (const operation of operationOrder) {
    for (const [key, entries] of groups.entries()) {
      const [, rawOperation] = key.split(":");
      if (Number(rawOperation) !== operation) {
        continue;
      }

      const attributeID = toInt(entries[0] && entries[0].modifiedAttributeID, 0);
      const currentValue = toFiniteNumber(attributes[attributeID], NaN);
      if (attributeID <= 0) {
        continue;
      }

      switch (operation) {
        case DOGMA_OP_PRE_ASSIGNMENT: {
          const lastEntry = entries[entries.length - 1] || null;
          if (lastEntry) {
            attributes[attributeID] = Number(lastEntry.value);
          }
          break;
        }
        case DOGMA_OP_PRE_MUL:
        case DOGMA_OP_PRE_DIV:
        case DOGMA_OP_POST_MUL:
        case DOGMA_OP_POST_DIV:
        case DOGMA_OP_POST_PERCENT:
        case DOGMA_OP_POST_PERCENT_UNNERFED: {
          const directFactors = [];
          const penalizedFactors = [];
          for (const entry of entries) {
            let factor = 1;
            if (
              operation === DOGMA_OP_POST_PERCENT ||
              operation === DOGMA_OP_POST_PERCENT_UNNERFED
            ) {
              factor = 1 + (toFiniteNumber(entry.value, 0) / 100);
            } else if (operation === DOGMA_OP_PRE_DIV || operation === DOGMA_OP_POST_DIV) {
              const divisor = toFiniteNumber(entry.value, NaN);
              factor = Number.isFinite(divisor) && Math.abs(divisor) > 1e-9
                ? 1 / divisor
                : 1;
            } else {
              factor = toFiniteNumber(entry.value, 1);
            }
            // The client's operators multiply by any value, a negative one
            // included (dogma/const.py dgmOperators).
            if (!Number.isFinite(factor)) {
              continue;
            }
            if (
              operation !== DOGMA_OP_POST_PERCENT_UNNERFED &&
              entry.stackingPenalized
            ) {
              penalizedFactors.push(factor);
            } else {
              directFactors.push(factor);
            }
          }

          const base = resolveModifierBaseValue(
            currentValue,
            attributeID,
            (
              operation === DOGMA_OP_POST_PERCENT ||
              operation === DOGMA_OP_POST_PERCENT_UNNERFED
            )
              ? 0
              : 1,
          );
          const directFactor = directFactors.reduce(
            (result, factor) => result * factor,
            1,
          );
          const penalizedFactor = getStackedMultiplierFactor(penalizedFactors);
          attributes[attributeID] = base * directFactor * penalizedFactor;
          break;
        }
        case DOGMA_OP_MOD_ADD: {
          const base = resolveModifierBaseValue(currentValue, attributeID, 0);
          const totalAdd = entries.reduce(
            (sum, entry) => sum + toFiniteNumber(entry.value, 0),
            0,
          );
          attributes[attributeID] = base + totalAdd;
          break;
        }
        case DOGMA_OP_MOD_SUB: {
          const base = resolveModifierBaseValue(currentValue, attributeID, 0);
          const totalSub = entries.reduce(
            (sum, entry) => sum + toFiniteNumber(entry.value, 0),
            0,
          );
          attributes[attributeID] = base - totalSub;
          break;
        }
        case DOGMA_OP_POST_ASSIGNMENT: {
          const lastEntry = entries[entries.length - 1] || null;
          if (lastEntry) {
            attributes[attributeID] = Number(lastEntry.value);
          }
          break;
        }
        default:
          break;
      }
    }
  }

  clampDogmaAttributes(attributes);

  // DELIBERATE — repo owner's decision, 2026-08-10. Every operation in
  // `operationOrder` has now run, so each attribute's chain is finished and this
  // is its output boundary: normalize here and nowhere earlier. Rounding between
  // operations would change the result instead of tidying it, because a later
  // operation reads the value a previous one wrote.
  //
  // What this removes is IEEE-754 representation error, not gameplay data:
  // 22400.000000000004 for 22400, 5999.999999999999 for a 6000 ms script cycle,
  // 0.36800000000000005 for a boosted resonance. It also collapses -0 to +0.
  //
  // normalizeDogmaFloat is GUARDED, and the guard is the load-bearing part. It
  // has TWO conditions, not one (4e818e08):
  //
  //   * |value| >= DOGMA_RELATIVE_GUARD_FLOOR (1e-2) — round unconditionally.
  //   * below that floor — decline to round whenever the 6-dp round would move
  //     the value by more than 1e-6 relative, so legitimately sub-micro
  //     attributes survive untouched: warpCapacitorNeed (564 types, down to
  //     1.38e-7, would otherwise become 0 and let those hulls warp free),
  //     jumpPortalConsumptionMassFactor (20 types, 1e-9), agility (287 types,
  //     4.363462e-6, would shift 8.3%). That is why referenceDataDogma-
  //     Precision's 3.369275e-7 chain output passes with this in place.
  //
  // The absolute floor is not belt-and-braces, it is what makes the relative
  // test mean what it says. A 6-dp round moves a value by at most 5e-7
  // absolute, so the RELATIVE move it produces is 5e-7 / |value|, which crosses
  // 1e-6 at |value| = 0.5. A relative-only guard therefore never selected
  // sub-micro attributes at all — it preserved *everything below a half* whose
  // seventh decimal was nonzero (1,357 values across 52 attributes, ordinary
  // multipliers like the damage resonances among them), which is the opposite
  // of the intent. The floor of 1e-2 is derived rather than chosen: it is the
  // only power of ten between the largest value the repo pins as protected
  // (trackingSpeed 0.001633333) and the smallest ordinary chain output that has
  // to be cleaned (a precursor turret spool of 0.06579388600947744). See
  // floatPrecision.js for the full derivation.
  //
  // Removing this regresses seven suites to a `22400.000000000004 !== 22400`
  // signature: armorCommandBurstGameplayParity, informationCommandBurst-
  // GameplayParity, shieldCommandBurstGameplayParity, skirmishCommandBurst-
  // GameplayParity, commandBurstParity, dogmaModuleParityView and
  // structureBurstProjectorParity. It has already been reverted once (68dfc49d)
  // and restored by owner decision. Do not remove it again without one.
  for (const attributeID of modifiedAttributeIDs) {
    const value = attributes[attributeID];
    if (typeof value === "number") {
      attributes[attributeID] = normalizeDogmaFloat(value);
    }
  }

  return attributes;
}

module.exports = {
  STACKING_DENOMINATORS,
  applyModifierGroups,
  clampDogmaAttributes,
  getDogmaAttributeDefaultValue,
  getStackedMultiplierFactor,
  resolveModifierBaseValue,
};
