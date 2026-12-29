"use strict";

const path = require("path");

const {
  TABLE,
  readStaticRows,
} = require(path.join(__dirname, "../../services/_shared/referenceData"));
const {
  ITEM_FLAGS,
  grantItemToCharacterLocation,
  restoreInventoryItemChangesAtomic,
} = require(path.join(__dirname, "../../services/inventory/itemStore"));
const {
  getTypeAttributeValue,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const {
  isBlueprintCopyRewardType,
  resolveBlueprintLootCopyState,
  ensureGrantedBlueprintCopyState,
} = require("../../services/inventory/blueprintRewardState");
const {
  getNpcBlueprintLootSources,
  resolveNpcBlueprintLootMetadata,
} = require("./npcBlueprintLootSources");
const { NPC_GROUP_CLASS } = require("./npcClassification");
const { resolveNpcDropIdentity } = require("./npcDropIdentity");
const { sizeBandOfDedRating } = require("../../services/dungeon/dedSiteFacts");
const {
  SIZE_BANDS,
  clearItemSizeBandCache,
  itemMatchesSizeBand,
} = require("./npcItemSizeBand");
const {
  clearItemGradeCaches,
  isSpecialGradeItem,
  npcMayDropItem,
  npcLootGradeKey,
} = require("./npcLootGrade");
const {
  listCodeLootTables,
  resolveLootTableForNpc,
} = require("./npcLootTableChoice");
const { getNpcTagLootSources } = require("./npcTagLootSources");
const { getNpcOfficerModuleSource } = require("./npcOfficerModules");
const {
  MINING_MODULE_GROUP_NAMES,
  itemWeaponFamily,
  npcMayDropForTank,
  npcMayDropForWeapons,
} = require("./npcWeaponFit");

const EXCLUDED_GROUP_NAMES = new Set([
  "wreck",
]);

const RULE_AMMO_GROUP_NAMES = new Set([
  "projectile ammo",
  "hybrid charge",
  "frequency crystal",
  "light missile",
  "heavy missile",
  "cruise missile",
  "rocket",
  "torpedo",
  "heavy assault missile",
  // Drop only from miners (npcWeaponFit.js).
  "mining crystal",
  "mercoxit mining crystal",
]);

const RULE_MODULE_GROUP_NAMES = new Set([
  "energy weapon",
  "hybrid weapon",
  "projectile weapon",
  "missile launcher light",
  "missile launcher rapid light",
  "missile launcher heavy",
  "missile launcher heavy assault",
  "missile launcher cruise",
  "missile launcher rocket",
  "missile launcher torpedo",
  // Drop only from miners (npcWeaponFit.js).
  ...MINING_MODULE_GROUP_NAMES,
  "armor repair unit",
  "armor plate",
  "armor hardener",
  "armor coating",
  "energized armor membrane",
  "shield booster",
  "shield extender",
  "shield hardener",
  "shield resistance amplifier",
  "capacitor recharger",
  "capacitor battery",
  "capacitor booster",
  "capacitor power relay",
  "capacitor flux coil",
  "shield power relay",
  "shield flux coil",
  "propulsion module",
]);

const RULE_UTILITY_GROUP_NAMES = new Set([
  "armor repair unit",
  "armor plate",
  "armor hardener",
  "armor coating",
  "energized armor membrane",
  "shield booster",
  "shield extender",
  "shield hardener",
  "shield resistance amplifier",
  "capacitor recharger",
  "capacitor battery",
  "capacitor booster",
  "capacitor power relay",
  "capacitor flux coil",
  "shield power relay",
  "shield flux coil",
  "propulsion module",
]);

const RULE_TRASH_GROUP_NAMES = new Set([
  "salvaged materials",
]);

// Salvage: what a Salvager takes from a wreck. A killed NPC's loot holds none
// (as in retail), whatever its table names.
function isSalvageItem(itemType) {
  return (
    RULE_TRASH_GROUP_NAMES.has(normalizeLowerText(itemType && itemType.groupName)) ||
    /^metal scraps$/i.test(String((itemType && itemType.name) || ""))
  );
}

let cachedGenericLootPool = null;
let cachedGenericLootPoolByTypeID = null;
let cachedRuleCandidatePools = null;
let cachedNpcDataModule = null;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toNonNegativeInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric >= 0 ? numeric : fallback;
}

function normalizeText(value) {
  return String(value || "").trim();
}

function normalizeLowerText(value) {
  return normalizeText(value).toLowerCase();
}

function getNpcDataModule() {
  if (!cachedNpcDataModule) {
    cachedNpcDataModule = require(path.join(__dirname, "npcData"));
  }
  return cachedNpcDataModule;
}

function chooseRandomEntry(entries, rng) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }

  return entries[Math.floor(rng() * entries.length)] || null;
}

// One of entries, uniformly, by the roll's own random source. A single entry is
// taken without a draw.
function pickUniform(entries, rng) {
  if (entries.length === 1) {
    return entries[0];
  }
  return entries[Math.min(entries.length - 1, Math.floor(rng() * entries.length))];
}

function chooseWeightedEntry(entries, rng) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }

  let totalWeight = 0;
  for (const entry of entries) {
    totalWeight += Math.max(1, toPositiveInt(entry && entry.weight, 1));
  }
  if (totalWeight <= 0) {
    return chooseRandomEntry(entries, rng);
  }

  let roll = rng() * totalWeight;
  for (const entry of entries) {
    roll -= Math.max(1, toPositiveInt(entry && entry.weight, 1));
    if (roll < 0) {
      return entry;
    }
  }

  return entries[entries.length - 1] || null;
}

function getGenericLootPool() {
  if (cachedGenericLootPool) {
    return cachedGenericLootPool;
  }

  cachedGenericLootPool = readStaticRows(TABLE.ITEM_TYPES)
    .filter((entry) => (
      entry &&
      toPositiveInt(entry.typeID, 0) > 0 &&
      String(entry.name || "").trim().length > 0 &&
      entry.published !== false &&
      !EXCLUDED_GROUP_NAMES.has(String(entry.groupName || "").trim().toLowerCase())
    ));
  cachedGenericLootPoolByTypeID = new Map(
    cachedGenericLootPool.map((entry) => [toPositiveInt(entry && entry.typeID, 0), entry]),
  );

  return cachedGenericLootPool;
}

function getGenericLootPoolByTypeID() {
  if (!(cachedGenericLootPoolByTypeID instanceof Map)) {
    getGenericLootPool();
  }
  return cachedGenericLootPoolByTypeID instanceof Map
    ? cachedGenericLootPoolByTypeID
    : new Map();
}

function clearRuleCandidateCache() {
  cachedRuleCandidatePools = null;
  gradedPoolsByPool = new WeakMap();
  fittedPoolsByPool = new WeakMap();
  minerPoolsByBandedPool = new WeakMap();
  clearItemGradeCaches();
  clearItemSizeBandCache();
}

// Builds the generic pool and every loot-table selector pool once, at startup, so the
// first NPC kill in a session does not pay for it inside a scene tick (it cost ~570 ms).
function warmNpcLootCaches() {
  const startedAtMs = Date.now();
  const pool = getGenericLootPool();
  let tableCount = 0;
  let selectorCount = 0;
  const npcData = getNpcDataModule();
  const tables = npcData && typeof npcData.listNpcLootTables === "function"
    ? npcData.listNpcLootTables()
    : [];
  for (const table of [...(Array.isArray(tables) ? tables : []), ...listCodeLootTables()]) {
    if (!table || typeof table !== "object") {
      continue;
    }
    tableCount += 1;
    for (const selector of Array.isArray(table.selectors) ? table.selectors : []) {
      if (selector && typeof selector === "object") {
        getRuleCandidatePool(selector);
        // Kills roll the selector at the dropping hull's band; warm each one.
        for (const hullSizeBand of [...SIZE_BANDS, UNSIZED_BAND]) {
          const bandedSelector = selectorForHullSizeBand(selector, hullSizeBand);
          if (bandedSelector !== selector) {
            getRuleCandidatePool(bandedSelector);
          }
        }
        selectorCount += 1;
      }
    }
  }
  return {
    poolSize: pool.length,
    tableCount,
    selectorCount,
    elapsedMs: Date.now() - startedAtMs,
  };
}

function isLikelyStackable(itemType) {
  const categoryID = toPositiveInt(itemType && itemType.categoryID, 0);
  return categoryID === 4 || categoryID === 5 || categoryID === 8 || categoryID === 17 || categoryID === 25;
}

function isDamageableChargeType(itemType) {
  return (
    toPositiveInt(itemType && itemType.categoryID, 0) === 8 &&
    Number(getTypeAttributeValue(itemType && itemType.typeID, "crystalsGetDamaged")) > 0
  );
}

// Charges a pilot keeps rather than expends: laser and mining crystals, and the
// scripts that swap a module's mode. A gun burns ammo every cycle, so a stack of
// 200 rounds is a plausible drop; a crystal is refitted and reused, so the same
// selector's range turns into two dozen of an item nobody needs two of.
//
// crystalsGetDamaged alone is not the test. It marks a crystal that wears out,
// which is true of the T2, faction and mining crystals but false for the plain
// T1 frequency crystals (Radio S, Microwave S, ...) -- those never degrade at
// all, so they are the *least* consumable charges in the game and would slip
// through. Every group whose name ends in "crystal" or "script" is reusable, and
// no expendable group is named that way, so the group name carries the rest.
const REUSABLE_CHARGE_GROUP_NAME_PATTERN = /(?:crystal|script)$/;

// A drop is meant to be a handful of spares, not a resupply.
const REUSABLE_CHARGE_MAX_QUANTITY = 8;

function isReusableChargeType(itemType) {
  if (toPositiveInt(itemType && itemType.categoryID, 0) !== 8) {
    return false;
  }
  if (isDamageableChargeType(itemType)) {
    return true;
  }
  return REUSABLE_CHARGE_GROUP_NAME_PATTERN.test(
    normalizeLowerText(itemType && itemType.groupName),
  );
}

// A fixed-size stack of itemType, cut to the reusable charge cap for a crystal
// or script (a sentry's ammo stack).
function capReusableChargeQuantity(itemType, quantity) {
  return isReusableChargeType(itemType) ? Math.min(quantity, REUSABLE_CHARGE_MAX_QUANTITY) : quantity;
}

// Ammo: any charge (category 8), as rounds, missiles, crystals and scripts are.
// A wreck holds at most one stack of it (a design decision): rule tables weight
// ammo at half or more of each draw, so a wreck of three draws was mostly ammo.
// Once a stack is in, the wreck's later draws skip ammo and take what else their
// pools hold. Authored guaranteed and required entries always drop.
const CHARGE_CATEGORY_ID = 8;

function isAmmoItem(itemType) {
  return toPositiveInt(itemType && itemType.categoryID, 0) === CHARGE_CATEGORY_ID;
}

// What one wreck's roll has placed so far, shared by its base and own tables.
function createWreckDrops() {
  return { hasAmmo: false };
}

function noteWreckDrops(wreckDrops, lootEntries) {
  if (lootEntries.some((entry) => isAmmoItem(entry.itemType))) {
    wreckDrops.hasAmmo = true;
  }
}

function withoutCappedAmmo(pool, wreckDrops) {
  return wreckDrops.hasAmmo ? pool.filter((itemType) => !isAmmoItem(itemType)) : pool;
}

function resolveLootSingleton(itemType, authoredSingleton = null) {
  if (isBlueprintCopyRewardType(itemType)) {
    return 2;
  }
  if (isLikelyStackable(itemType)) {
    return isDamageableChargeType(itemType) && authoredSingleton === true;
  }
  // Generated modules have no fitted state and should arrive packaged. Keep
  // explicit singleton choices for authored loot and other item categories.
  return authoredSingleton === null
    ? toPositiveInt(itemType && itemType.categoryID, 0) !== 7
    : authoredSingleton === true;
}

function resolveExplicitLootItemType(typeID) {
  const normalizedTypeID = toPositiveInt(typeID, 0);
  if (normalizedTypeID <= 0) {
    return null;
  }

  return getGenericLootPoolByTypeID().get(normalizedTypeID) || null;
}

function isTechTwoItem(itemType) {
  return /\bII\b/.test(String(itemType && itemType.name || ""));
}

function isBlueprintType(itemType) {
  return (
    toPositiveInt(itemType && itemType.categoryID, 0) === 9 ||
    normalizeLowerText(itemType && itemType.groupName).includes("blueprint") ||
    normalizeLowerText(itemType && itemType.name).includes("blueprint")
  );
}

function selectorAllowsSpecialGrade(selector = {}) {
  const grade = normalizeLowerText(selector.grade || selector.tier);
  return (
    selector.allowSpecialGrade === true ||
    ["faction", "commander", "deadspace", "officer", "special"].includes(grade)
  );
}

function normalizeSelectorList(value) {
  if (Array.isArray(value)) {
    return value
      .map((entry) => normalizeLowerText(entry))
      .filter(Boolean);
  }
  const normalized = normalizeLowerText(value);
  return normalized ? [normalized] : [];
}

function normalizeSelectorNumberList(value) {
  const entries = Array.isArray(value) ? value : [value];
  return entries
    .map((entry) => toPositiveInt(entry, 0))
    .filter((entry) => entry > 0);
}

function itemMatchesTextFilters(itemType, selector = {}) {
  const itemName = normalizeLowerText(itemType && itemType.name);
  const groupName = normalizeLowerText(itemType && itemType.groupName);
  const itemText = `${itemName} ${groupName}`;
  const nameIncludes = [
    ...normalizeSelectorList(selector.nameIncludes),
    ...normalizeSelectorList(selector.itemNameIncludes),
  ];
  if (
    nameIncludes.length > 0 &&
    !nameIncludes.some((needle) => itemText.includes(needle))
  ) {
    return false;
  }

  const nameExcludes = [
    ...normalizeSelectorList(selector.nameExcludes),
    ...normalizeSelectorList(selector.itemNameExcludes),
  ];
  if (
    nameExcludes.length > 0 &&
    nameExcludes.some((needle) => itemText.includes(needle))
  ) {
    return false;
  }

  const groupNames = normalizeSelectorList(selector.groupNames || selector.groupName);
  if (groupNames.length > 0 && !groupNames.includes(groupName)) {
    return false;
  }

  const categoryIDs = normalizeSelectorNumberList(selector.categoryIDs || selector.categoryID);
  if (
    categoryIDs.length > 0 &&
    !categoryIDs.includes(toPositiveInt(itemType && itemType.categoryID, 0))
  ) {
    return false;
  }

  return true;
}

function isRuleEligibleBaseItem(itemType, selector = {}) {
  return (
    itemType &&
    toPositiveInt(itemType.typeID, 0) > 0 &&
    normalizeText(itemType.name) &&
    itemType.published !== false &&
    !isBlueprintType(itemType) &&
    (selectorAllowsSpecialGrade(selector) || !isSpecialGradeItem(itemType)) &&
    !isTechTwoItem(itemType)
  );
}

// --- Item size -----------------------------------------------------------------
//
// Item size bands are in npcItemSizeBand.js.

// The band of a hull that cannot be classified: only unsized items fit it.
const UNSIZED_BAND = "unsized";
const SIZED_SELECTOR_KINDS = new Set(["ammo", "charge", "module", "utility", "tank"]);

function getSelectorKind(selector = {}) {
  return normalizeLowerText(selector.kind || selector.type || "any");
}

// The size band of the dropping hull (its drop identity's). An overseer's
// structure or sentry has no ship hull: in a DED complex it takes the band of the
// site's rating (dedSiteFacts.sizeBandOfDedRating), as the site's deadspace modules
// do. UNSIZED_BAND for any other hull that cannot be classified; null when the
// roll names no NPC at all (a table rolled outside a kill, e.g. a report), which
// leaves selectors as authored.
function resolveHullSizeBand(identity) {
  if (!(identity.hullTypeID > 0)) {
    return null;
  }
  if (identity.sizeBand) {
    return identity.sizeBand;
  }
  if (identity.groupClass === NPC_GROUP_CLASS.OVERSEER && identity.dedSite) {
    return sizeBandOfDedRating(identity.dedSite.rating);
  }
  return UNSIZED_BAND;
}

// A sized selector that names no sizeBand takes the hull's; an authored
// sizeBand always wins.
function selectorForHullSizeBand(selector = {}, hullSizeBand = null) {
  if (
    !hullSizeBand ||
    normalizeLowerText(selector.sizeBand) ||
    !SIZED_SELECTOR_KINDS.has(getSelectorKind(selector))
  ) {
    return selector;
  }
  return { ...selector, sizeBand: hullSizeBand };
}

// Miners' gear is unsized (a design decision): mining lasers, strip miners and
// mining crystals drop whatever the hull's band, a barge's or exhumer's too.
function isUnsizedForNpc(itemType, identity) {
  return itemWeaponFamily(itemType) === "mining" && identity.weaponFamilies.includes("mining");
}

// The selector's pool at the dropping hull's band. A miner's pool keeps the
// mining gear the band cut out. Cached per banded pool.
let minerPoolsByBandedPool = new WeakMap();

function ruleCandidatePoolForNpc(selector, identity) {
  const bandedSelector = selectorForHullSizeBand(selector, resolveHullSizeBand(identity));
  const bandedPool = getRuleCandidatePool(bandedSelector);
  if (bandedSelector === selector || !identity.weaponFamilies.includes("mining")) {
    return bandedPool;
  }
  if (!minerPoolsByBandedPool.has(bandedPool)) {
    const banded = new Set(bandedPool);
    minerPoolsByBandedPool.set(bandedPool, getRuleCandidatePool(selector)
      .filter((itemType) => banded.has(itemType) || isUnsizedForNpc(itemType, identity)));
  }
  return minerPoolsByBandedPool.get(bandedPool);
}

function itemMatchesLootSelector(itemType, selector = {}) {
  if (!isRuleEligibleBaseItem(itemType, selector)) {
    return false;
  }
  if (!itemMatchesTextFilters(itemType, selector)) {
    return false;
  }

  const kind = normalizeLowerText(selector.kind || selector.type || "any");
  const groupName = normalizeLowerText(itemType.groupName);
  const categoryID = toPositiveInt(itemType.categoryID, 0);

  if (kind === "ammo" || kind === "charge") {
    return (
      categoryID === 8 &&
      RULE_AMMO_GROUP_NAMES.has(groupName) &&
      itemMatchesSizeBand(itemType, selector.sizeBand)
    );
  }

  if (kind === "module") {
    return (
      categoryID === 7 &&
      RULE_MODULE_GROUP_NAMES.has(groupName) &&
      itemMatchesSizeBand(itemType, selector.sizeBand)
    );
  }

  if (kind === "utility" || kind === "tank") {
    return (
      categoryID === 7 &&
      RULE_UTILITY_GROUP_NAMES.has(groupName) &&
      itemMatchesSizeBand(itemType, selector.sizeBand)
    );
  }

  if (kind === "trash" || kind === "salvage") {
    return (
      (
        RULE_TRASH_GROUP_NAMES.has(groupName) ||
        /^metal scraps$/i.test(String(itemType.name || ""))
      ) &&
      !/skill|skin|blueprint|plex|extractor|injector|biomass/i.test(String(itemType.name || ""))
    );
  }

  return true;
}

function getRuleSelectorCacheKey(selector = {}) {
  return JSON.stringify({
    kind: normalizeLowerText(selector.kind || selector.type || "any"),
    sizeBand: normalizeLowerText(selector.sizeBand),
    tier: normalizeLowerText(selector.tier || "low"),
    grade: normalizeLowerText(selector.grade),
    allowSpecialGrade: selector.allowSpecialGrade === true,
    nameIncludes: [
      ...normalizeSelectorList(selector.nameIncludes),
      ...normalizeSelectorList(selector.itemNameIncludes),
    ],
    nameExcludes: [
      ...normalizeSelectorList(selector.nameExcludes),
      ...normalizeSelectorList(selector.itemNameExcludes),
    ],
    groupNames: normalizeSelectorList(selector.groupNames || selector.groupName),
    categoryIDs: normalizeSelectorNumberList(selector.categoryIDs || selector.categoryID),
  });
}

function getRuleCandidatePool(selector = {}) {
  if (!(cachedRuleCandidatePools instanceof Map)) {
    cachedRuleCandidatePools = new Map();
  }

  const cacheKey = getRuleSelectorCacheKey(selector);
  if (cachedRuleCandidatePools.has(cacheKey)) {
    return cachedRuleCandidatePools.get(cacheKey);
  }

  // A sized pool is its unsized pool cut to the band, so a selector's pools for
  // every hull band cost one scan of the item catalog, not one each.
  const sizeBand = normalizeLowerText(selector.sizeBand);
  const pool = sizeBand && SIZED_SELECTOR_KINDS.has(getSelectorKind(selector))
    ? getRuleCandidatePool({ ...selector, sizeBand: "" })
      .filter((itemType) => itemMatchesSizeBand(itemType, sizeBand))
    : getGenericLootPool()
      .filter((itemType) => itemMatchesLootSelector(itemType, selector));
  cachedRuleCandidatePools.set(cacheKey, pool);
  return pool;
}

// A pool cut to what the dropping NPC's grade allows (see npcLootGrade.js),
// cached per pool and grade.
let gradedPoolsByPool = new WeakMap();

function poolForNpcGrade(pool, npcGrade) {
  const gradeKey = npcLootGradeKey(npcGrade);
  if (!gradeKey) {
    return pool;
  }
  let byGrade = gradedPoolsByPool.get(pool);
  if (!byGrade) {
    byGrade = new Map();
    gradedPoolsByPool.set(pool, byGrade);
  }
  if (!byGrade.has(gradeKey)) {
    byGrade.set(gradeKey, pool.filter((itemType) => npcMayDropItem(npcGrade, itemType)));
  }
  return byGrade.get(gradeKey);
}

// A pool cut to what the dropping NPC fits (npcWeaponFit.js): weapons and ammo
// of its own weapon families only, and no tank modules of the layer it does not
// tank on. sizedBySelector says the pool's selector already sized it to the
// hull's band (a sized kind: module, ammo, ...). Any other pool (kind "any", a
// component, the generic pool) also keeps its weapons and ammo to the hull's
// band here; a miner's mining gear is unsized. A kill's pools hold no salvage,
// so a selector of salvage alone rolls nothing and is skipped.
// A roll that names no NPC (a table rolled outside a kill) keeps its pools as
// they were before the weapon match: a sized selector's pool holds no mining
// gear, and the rest is uncut. Cached per pool and NPC fit.
let fittedPoolsByPool = new WeakMap();

function poolForNpcFit(pool, identity, { sizedBySelector = false } = {}) {
  const hasNpc = identity.hullTypeID > 0;
  if (!hasNpc && !sizedBySelector) {
    return pool;
  }
  const hullSizeBand = sizedBySelector ? null : resolveHullSizeBand(identity);
  const fitKey = [
    hasNpc ? identity.weaponFamilies.join(",") : "no-npc",
    identity.tank || "",
    hullSizeBand || "",
  ].join("|");
  let byFit = fittedPoolsByPool.get(pool);
  if (!byFit) {
    byFit = new Map();
    fittedPoolsByPool.set(pool, byFit);
  }
  if (!byFit.has(fitKey)) {
    byFit.set(fitKey, pool.filter((itemType) => (hasNpc
      ? !isSalvageItem(itemType) &&
        npcMayDropForWeapons(identity, itemType) &&
        npcMayDropForTank(identity, itemType) &&
        (!hullSizeBand || !itemWeaponFamily(itemType) || isUnsizedForNpc(itemType, identity) ||
          itemMatchesSizeBand(itemType, hullSizeBand))
      : itemWeaponFamily(itemType) !== "mining")));
  }
  return byFit.get(fitKey);
}

// One item of the pool for this NPC. An NPC of two weapon families drops either
// at equal odds (a design decision), however many items each has in the pool:
// when the draw lands on a weapon or charge, its family is drawn again, evenly,
// among the NPC's families the pool holds.
function chooseItemForNpc(pool, identity) {
  const itemType = chooseRandomEntry(pool, identity.random);
  const family = itemWeaponFamily(itemType);
  if (!family || !(identity.weaponFamilies.length > 1)) {
    return itemType;
  }
  const byFamily = new Map();
  for (const candidate of pool) {
    const candidateFamily = itemWeaponFamily(candidate);
    if (candidateFamily) {
      if (!byFamily.has(candidateFamily)) byFamily.set(candidateFamily, []);
      byFamily.get(candidateFamily).push(candidate);
    }
  }
  if (byFamily.size < 2) {
    return itemType;
  }
  const families = [...byFamily.keys()].sort();
  return chooseRandomEntry(byFamily.get(pickUniform(families, identity.random)), identity.random);
}

function rollQuantity(minimum, maximum, rng) {
  const minQuantity = Math.max(1, toPositiveInt(minimum, 1));
  const maxQuantity = Math.max(minQuantity, toPositiveInt(maximum, minQuantity));
  return minQuantity + Math.floor(rng() * ((maxQuantity - minQuantity) + 1));
}

// The authored ranges are written for ammo and are right for it. Rather than
// splitting every ammo selector in the data into ammo and crystal variants --
// an edit that would have to be redone on every content drop -- clamp the one
// item kind the range does not suit, at the point the quantity is rolled.
function rollLootQuantity(itemType, minimum, maximum, rng) {
  if (!isReusableChargeType(itemType)) {
    return rollQuantity(minimum, maximum, rng);
  }
  const authoredMax = Math.max(1, toPositiveInt(maximum, toPositiveInt(minimum, 1)));
  return rollQuantity(1, Math.min(authoredMax, REUSABLE_CHARGE_MAX_QUANTITY), rng);
}

function buildLootBlueprintStates(itemType, entrySpec, quantity, identity) {
  const hasRunMetadata = ["runsRemaining", "licensedRuns", "blueprintRuns", "licensedRunsMin", "licensedRunsMax"]
    .some((field) => entrySpec[field] !== undefined && entrySpec[field] !== null);
  const spec = hasRunMetadata ? entrySpec : {
    ...(resolveNpcBlueprintLootMetadata(itemType.typeID, identity) || {}),
    ...entrySpec,
  };
  return Array.from({ length: quantity }, () => resolveBlueprintLootCopyState(itemType, spec, identity));
}

function buildExplicitLootEntry(entrySpec = {}, identity) {
  const itemType = resolveExplicitLootItemType(entrySpec.typeID);
  if (!itemType) {
    return null;
  }

  const minQuantity = Math.max(
    1,
    toPositiveInt(
      entrySpec.minQuantity,
      toPositiveInt(entrySpec.quantity, 1),
    ),
  );
  const maxQuantity = Math.max(
    minQuantity,
    toPositiveInt(entrySpec.maxQuantity, minQuantity),
  );
  const singleton = resolveLootSingleton(
    itemType,
    typeof entrySpec.singleton === "boolean" ? entrySpec.singleton : null,
  );

  const quantity = singleton && singleton !== 2
    ? 1
    : rollLootQuantity(itemType, minQuantity, maxQuantity, identity.random);
  const blueprintStates = singleton === 2
    ? buildLootBlueprintStates(itemType, entrySpec, quantity, identity)
    : null;
  return {
    itemType,
    typeID: itemType.typeID,
    name: itemType.name,
    quantity,
    singleton,
    ...(blueprintStates ? { blueprintState: blueprintStates[0], blueprintStates } : {}),
  };
}

function buildRuleLootEntry(itemType, selector, lootTable, rng) {
  if (!itemType) {
    return null;
  }

  const singleton = resolveLootSingleton(
    itemType,
    typeof selector.singleton === "boolean" ? selector.singleton : null,
  );
  // Packaging does not make modules use the bulk ammo/material drop counts.
  const bulkQuantity = isLikelyStackable(itemType) || selector.singleton === false;
  const quantity = singleton
    ? 1
    : rollLootQuantity(
      itemType,
      selector.minQuantity ?? selector.quantityMin ?? (bulkQuantity ? lootTable.stackableMinQuantity : 1),
      selector.maxQuantity ?? selector.quantityMax ?? (bulkQuantity ? lootTable.stackableMaxQuantity : 1),
      rng,
    );

  return {
    itemType,
    typeID: itemType.typeID,
    name: itemType.name,
    quantity,
    singleton,
  };
}

// Authored entries name their item, so the grade and salvage checks read it
// here, before any is chosen: a weighted roll then picks among what the NPC may
// drop. A roll that names no NPC keeps every entry.
function filterEntrySpecsForNpc(entrySpecs, identity) {
  const npcGrade = identity.grade;
  const specs = Array.isArray(entrySpecs) ? entrySpecs : [];
  const graded = Boolean(npcLootGradeKey(npcGrade));
  if (!graded && !(identity.hullTypeID > 0)) {
    return specs;
  }
  return specs.filter((entrySpec) => {
    const itemType = resolveExplicitLootItemType(entrySpec && entrySpec.typeID);
    return !itemType || (
      !(identity.hullTypeID > 0 && isSalvageItem(itemType)) &&
      (!graded || npcMayDropItem(npcGrade, itemType))
    );
  });
}

function rollExplicitLootEntries(lootTable = null, identity, wreckDrops) {
  if (!lootTable || typeof lootTable !== "object") {
    return [];
  }

  const lootEntries = [];
  const guaranteedEntries = filterEntrySpecsForNpc(lootTable.guaranteedEntries, identity);
  for (const entrySpec of guaranteedEntries) {
    const lootEntry = buildExplicitLootEntry(entrySpec, identity);
    if (lootEntry) {
      lootEntries.push(lootEntry);
    }
  }
  noteWreckDrops(wreckDrops, lootEntries);

  const weightedEntries = filterEntrySpecsForNpc(lootTable.entries, identity)
    .filter((entry) => toPositiveInt(entry && entry.typeID, 0) > 0);
  if (weightedEntries.length === 0) {
    return lootEntries;
  }

  const minEntries = toNonNegativeInt(lootTable.minEntries, 1);
  const maxEntries = Math.max(minEntries, toNonNegativeInt(lootTable.maxEntries, minEntries));
  const entryCount = minEntries + Math.floor(identity.random() * ((maxEntries - minEntries) + 1));
  const allowDuplicates = lootTable.allowDuplicates === true;
  let candidateEntries = [...weightedEntries];

  for (let index = 0; index < entryCount; index += 1) {
    if (wreckDrops.hasAmmo) {
      candidateEntries = candidateEntries.filter((entrySpec) => (
        !isAmmoItem(resolveExplicitLootItemType(entrySpec.typeID))
      ));
    }
    if (candidateEntries.length === 0) {
      break;
    }

    const chosenSpec = chooseWeightedEntry(candidateEntries, identity.random);
    if (!chosenSpec) {
      continue;
    }

    const lootEntry = buildExplicitLootEntry(chosenSpec, identity);
    if (lootEntry) {
      lootEntries.push(lootEntry);
      noteWreckDrops(wreckDrops, [lootEntry]);
    }

    if (!allowDuplicates) {
      const chosenIndex = candidateEntries.indexOf(chosenSpec);
      if (chosenIndex >= 0) {
        candidateEntries.splice(chosenIndex, 1);
      }
    }
  }

  return lootEntries;
}

function rollRequiredLootEntries(lootTable = null, identity) {
  if (!lootTable || typeof lootTable !== "object") {
    return [];
  }
  const requiredDrops = filterEntrySpecsForNpc(lootTable.requiredDrops, identity);
  const entries = [];
  for (const entrySpec of requiredDrops) {
    const lootEntry = buildExplicitLootEntry(entrySpec, identity);
    if (lootEntry) {
      entries.push(lootEntry);
    }
  }
  return entries;
}

function getBaseRuleID(lootTable = null) {
  return normalizeText(lootTable && (
    lootTable.baseRuleID ||
    lootTable.baseLootTableID
  ));
}

function resolveBaseLootTable(baseRuleID) {
  const normalizedBaseRuleID = normalizeText(baseRuleID);
  if (!normalizedBaseRuleID) {
    return null;
  }
  const npcData = getNpcDataModule();
  return npcData && typeof npcData.getNpcLootTable === "function"
    ? npcData.getNpcLootTable(normalizedBaseRuleID)
    : null;
}

function rollRuleLootEntries(lootTable = null, identity, wreckDrops) {
  if (!lootTable || typeof lootTable !== "object") {
    return [];
  }

  const emptyChance = Math.max(0, Math.min(1, Number(lootTable.emptyChance) || 0));
  if (emptyChance > 0 && identity.random() < emptyChance) {
    return [];
  }

  const selectors = (Array.isArray(lootTable.selectors) ? lootTable.selectors : [])
    .filter((selector) => selector && typeof selector === "object");
  if (selectors.length === 0) {
    return [];
  }

  const minEntries = toNonNegativeInt(lootTable.minEntries, 0);
  const maxEntries = Math.max(minEntries, toNonNegativeInt(lootTable.maxEntries, minEntries));
  const entryCount = minEntries + Math.floor(identity.random() * ((maxEntries - minEntries) + 1));
  if (entryCount <= 0) {
    return [];
  }

  const allowDuplicates = lootTable.allowDuplicates === true;
  const lootEntries = [];
  const usedTypeIDs = new Set();
  const npcGrade = identity.grade;
  let candidateSelectors = selectors
    .map((selector) => ({
      selector,
      weight: Math.max(1, toPositiveInt(selector.weight, 1)),
      pool: poolForNpcFit(
        poolForNpcGrade(ruleCandidatePoolForNpc(selector, identity), npcGrade),
        identity,
        { sizedBySelector: SIZED_SELECTOR_KINDS.has(getSelectorKind(selector)) },
      ),
    }))
    .filter((entry) => entry.pool.length > 0);

  for (let index = 0; index < entryCount; index += 1) {
    if (candidateSelectors.length === 0) {
      break;
    }

    const selected = chooseWeightedEntry(candidateSelectors, identity.random);
    if (!selected) {
      break;
    }

    // A selector whose pool the used types and the ammo cap empty is dropped,
    // and the slot is drawn again from the rest.
    const availablePool = withoutCappedAmmo(allowDuplicates
      ? selected.pool
      : selected.pool.filter((itemType) => !usedTypeIDs.has(toPositiveInt(itemType && itemType.typeID, 0))),
    wreckDrops);
    if (availablePool.length <= 0) {
      candidateSelectors = candidateSelectors.filter((entry) => entry !== selected);
      index -= 1;
      continue;
    }

    const itemType = chooseItemForNpc(availablePool, identity);
    const lootEntry = buildRuleLootEntry(itemType, selected.selector, lootTable, identity.random);
    if (!lootEntry) {
      continue;
    }
    usedTypeIDs.add(toPositiveInt(lootEntry.typeID, 0));
    lootEntries.push(lootEntry);
    noteWreckDrops(wreckDrops, [lootEntry]);
  }

  return lootEntries;
}

function rollNpcLootEntriesInternal(lootTable = null, visitedBaseRuleIDs = new Set(), identity, wreckDrops) {
  const pool = getGenericLootPool();
  if (!lootTable || pool.length === 0) {
    return [];
  }

  const baseRuleID = getBaseRuleID(lootTable);
  const baseEntries = [];
  if (baseRuleID && !visitedBaseRuleIDs.has(baseRuleID)) {
    visitedBaseRuleIDs.add(baseRuleID);
    baseEntries.push(...rollNpcLootEntriesInternal(
      resolveBaseLootTable(baseRuleID),
      visitedBaseRuleIDs,
      identity,
      wreckDrops,
    ));
  }

  const requiredEntries = rollRequiredLootEntries(lootTable, identity);
  noteWreckDrops(wreckDrops, requiredEntries);
  if (baseRuleID) {
    return [
      ...baseEntries,
      ...requiredEntries,
    ];
  }

  if (
    normalizeLowerText(lootTable.mode) === "rule" ||
    Array.isArray(lootTable.selectors)
  ) {
    return [
      ...rollRuleLootEntries(lootTable, identity, wreckDrops),
      ...requiredEntries,
    ];
  }

  const hasExplicitLootEntries =
    Array.isArray(lootTable.entries) &&
    lootTable.entries.length > 0;
  const hasGuaranteedLootEntries =
    Array.isArray(lootTable.guaranteedEntries) &&
    lootTable.guaranteedEntries.length > 0;
  if (hasExplicitLootEntries || hasGuaranteedLootEntries) {
    return [
      ...rollExplicitLootEntries(lootTable, identity, wreckDrops),
      ...requiredEntries,
    ];
  }
  if (
    lootTable.disableRandomLoot === true ||
    (
      toNonNegativeInt(lootTable.minEntries, 1) === 0 &&
      toNonNegativeInt(lootTable.maxEntries, 1) === 0
    )
  ) {
    return requiredEntries;
  }

  const minEntries = toPositiveInt(lootTable.minEntries, 1);
  const maxEntries = Math.max(minEntries, toPositiveInt(lootTable.maxEntries, minEntries));
  const entryCount = minEntries + Math.floor(identity.random() * ((maxEntries - minEntries) + 1));
  const gradedPool = poolForNpcFit(poolForNpcGrade(pool, identity.grade), identity);
  const lootEntries = [];
  // Malformed authored metadata is a content error even if this roll happens
  // to pick a non-blueprint. Missing metadata uses the owner's fallback policy.
  if (["runsRemaining", "licensedRuns", "blueprintRuns", "licensedRunsMin", "licensedRunsMax"]
    .some((field) => lootTable[field] !== undefined && lootTable[field] !== null)) {
    const blueprintType = pool.find(isBlueprintCopyRewardType);
    if (blueprintType) resolveBlueprintLootCopyState(blueprintType, lootTable, identity);
  }

  for (let index = 0; index < entryCount; index += 1) {
    const itemType = chooseItemForNpc(withoutCappedAmmo(gradedPool, wreckDrops), identity);
    if (!itemType) {
      continue;
    }
    wreckDrops.hasAmmo = wreckDrops.hasAmmo || isAmmoItem(itemType);

    const stackableMinQuantity = toPositiveInt(lootTable.stackableMinQuantity, 1);
    const stackableMaxQuantity = Math.max(
      stackableMinQuantity,
      toPositiveInt(lootTable.stackableMaxQuantity, stackableMinQuantity),
    );
    const singleton = resolveLootSingleton(itemType);
    const quantity = !singleton && isLikelyStackable(itemType)
      ? rollLootQuantity(itemType, stackableMinQuantity, stackableMaxQuantity, identity.random)
      : 1;

    lootEntries.push({
      itemType,
      typeID: itemType.typeID,
      name: itemType.name,
      quantity,
      singleton,
      ...(singleton === 2 ? {
        blueprintState: buildLootBlueprintStates(itemType, lootTable, 1, identity)[0],
      } : {}),
    });
  }

  return [
    ...lootEntries,
    ...requiredEntries,
  ];
}

// Rolls the loot of one dying NPC. options are the NPC and the roll's random
// source, as npcDropIdentity.resolveNpcDropIdentity takes them ({ npc, entity,
// systemID, random, seed }); its drop identity is resolved once, here, and every
// sub-roll reads it. With no NPC the table is rolled as authored.
function rollNpcLootEntries(authoredLootTable = null, options = {}) {
  const identity = resolveNpcDropIdentity(options);
  const lootTable = resolveLootTableForNpc(authoredLootTable, identity, (lootTableID) => {
    const npcData = getNpcDataModule();
    return npcData && typeof npcData.getNpcLootTable === "function"
      ? npcData.getNpcLootTable(lootTableID)
      : null;
  });
  const entries = rollNpcLootEntriesInternal(lootTable, new Set(), identity, createWreckDrops());
  const authoredTypeIDs = new Set([...entries.map((entry) => Number(entry.typeID)),
    ...["entries", "guaranteedEntries", "requiredDrops"]
    .flatMap((field) => Array.isArray(lootTable && lootTable[field]) ? lootTable[field] : [])
    .map((entry) => Number(entry.typeID))]);
  for (const record of getNpcBlueprintLootSources(identity)) {
    const candidates = record.rewards.filter((entry) => !authoredTypeIDs.has(Number(entry.typeID)));
    if (candidates.length === 0 || (record.chance < 1 && identity.random() >= record.chance)) continue;
    const selected = pickUniform(candidates, identity.random);
    const entry = buildExplicitLootEntry(selected, identity);
    if (entry) entries.push({ ...entry, blueprintSourceID: record.sourceID });
  }
  // Officer modules and tags come after the table roll, so an empty or pending
  // table still yields them.
  if (lootTable) {
    const officerModules = getNpcOfficerModuleSource(identity);
    if (officerModules && identity.random() < officerModules.chance) {
      const typeID = pickUniform(officerModules.typeIDs, identity.random);
      const entry = buildExplicitLootEntry({ typeID, quantity: 1 }, identity);
      if (entry) entries.push({ ...entry, officerModuleSourceID: officerModules.sourceID });
    }
    for (const record of getNpcTagLootSources(identity)) {
      const typeID = pickUniform(record.typeIDs, identity.random);
      const entry = buildExplicitLootEntry({ typeID, quantity: 1 }, identity);
      if (entry) entries.push({ ...entry, tagSourceID: record.sourceID });
    }
  }
  return entries;
}

function seedNpcShipLoot(characterID, shipID, lootTable = null, options = {}) {
  const lootEntries = rollNpcLootEntries(lootTable, options);
  const changes = [];
  const copyItemIDs = [];
  const compensate = (failure) => {
    // Grant changes retain exact pre-merge rows, so compensation restores old
    // stack quantities and removes only inventory created by this invocation.
    const restored = restoreInventoryItemChangesAtomic(changes);
    if (!restored.success) return { ...failure, ambiguous: true,
      compensationError: restored.errorMsg || "NPC_LOOT_COMPENSATION_FAILED" };
    if (copyItemIDs.length > 0) {
      const industry = require("../../services/industry/industryRuntimeState");
      let removed = true;
      for (const itemID of copyItemIDs) {
        if (!industry.removeBlueprintState(itemID)) removed = false;
      }
      if (!removed) return { ...failure, ambiguous: true,
        compensationError: "NPC_LOOT_BLUEPRINT_COMPENSATION_FAILED" };
    }
    return failure;
  };

  for (const lootEntry of lootEntries) {
    const grantResult = grantItemToCharacterLocation(
      characterID,
      shipID,
      ITEM_FLAGS.CARGO_HOLD,
      lootEntry.itemType,
      lootEntry.quantity,
      {
        singleton: lootEntry.singleton,
        transient: options.transient === true,
      },
    );
    if (!grantResult.success) {
      return compensate(grantResult);
    }
    changes.push(...((grantResult.data && grantResult.data.changes) || []));

    if (lootEntry.singleton === 2) {
      copyItemIDs.push(...grantResult.data.items.map((item) => item.itemID));
      for (const [index, item] of grantResult.data.items.entries()) {
        const copyStateResult = ensureGrantedBlueprintCopyState(
          [item],
          lootEntry.blueprintStates && lootEntry.blueprintStates[index] || lootEntry.blueprintState,
        );
        if (!copyStateResult.success) {
          return compensate(copyStateResult);
        }
      }
    }
  }

  return {
    success: true,
    data: {
      lootEntries: lootEntries.map((entry) => ({
        typeID: entry.typeID,
        name: entry.name,
        quantity: entry.quantity,
      })),
      changes,
    },
  };
}

module.exports = {
  capReusableChargeQuantity,
  rollNpcLootEntries,
  seedNpcShipLoot,
  warmNpcLootCaches,
  _testing: {
    clearRuleCandidateCache,
    getRuleCandidatePool,
    itemMatchesLootSelector,
  },
};
