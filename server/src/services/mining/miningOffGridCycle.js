"use strict";

// Mining with no scene under it.
//
// An unobserved miner has no entity, so it has no fitted items and no skillMap
// to hand `buildMiningModuleSnapshot`. It has a stored fit instead. This module
// reconstructs plausible Dogma items from that fit, resolves the system's roids
// from the persisted per-system state, and then runs discrete cycles through
// `miningCycleArithmetic.computeMiningCycleOutcome` -- the same function the
// observed path in `miningRuntime.executeMiningCycle` runs.
//
// That last part is the whole point. What was here before computed
// `cycles x miningAmountM3` and called it a yield: no waste roll, no critical
// roll, no clamp against the roid, no clamp against the hold. An observed miner
// and an unobserved one with the same fit on the same roid returned different
// numbers, which is exactly the drift two code paths for one answer produce.
//
// Cadence is elapsed time, not a timer. An unobserved miner is not on the
// 100 ms tick, so cycles are derived from how long it has been mining and
// capped -- a miner that was dematerialised for an hour catches up to the cap
// rather than mining an hour of cycles in one frame.

const path = require("path");
const { isCrystalTargetCompatibleWithYield } = require("./miningTargetCompatibility");

const {
  computeMiningCycleOutcome: defaultComputeMiningCycleOutcome,
} = require(path.join(__dirname, "./miningCycleArithmetic"));

// A cycle is minutes long, so this is hours of catch-up rather than a
// throttle anyone will meet in normal play. It exists so a miner restored from
// a month-old save cannot empty a belt in one pass.
const DEFAULT_MAX_CYCLES_PER_RUN = 240;
// Fitted module items need itemIDs. Negative ones cannot collide with anything
// the inventory projection issues, and the ship is always -1.
const SHIP_PSEUDO_ITEM_ID = -1;
const FIRST_MODULE_PSEUDO_ITEM_ID = 2;
// The Dogma fit graph counts a module only in a fitting slot, so every module of
// the pseudo-fit needs the flag of one. These are all the slots: high, medium,
// low, rig, subsystem and service (SLOT_FAMILY_FLAGS in liveFittingState). The
// graph asks only whether the flag is a slot, not which kind of slot it is.
const SLOT_FLAGS = Object.freeze([[27, 34], [19, 26], [11, 18], [92, 99], [125, 132], [164, 171]]
  .flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, index) => first + index)));
// Port 261115.2 (#511): fit snapshots kept per service (cacheFitSnapshots). Stock
// 261115.2 builds a mining module's and a mining drone's attributes from a full
// Dogma fit graph, about a millisecond per module, and the Living Universe asks
// for the same doctrine fit's channels many times per pass and every pass. A
// snapshot depends only on the inputs in its key and on static Dogma data, so a
// kept one is the one a rebuild would return. Bounded: the map is cleared when
// it reaches this many fits, or when the snapshots kept (crystal variants
// included) reach about this many bytes. A module snapshot carries the module's,
// the charge's and the ship's attribute maps, so its size is estimated from
// their entries (approxFitSnapshotBytes; miningOffGridFitSnapshotSizeWorld
// checks the estimate against a real fit).
const FIT_SNAPSHOT_CACHE_LIMIT = 512;
const FIT_SNAPSHOT_CACHE_BYTES = 20 * 1024 * 1024;
const SNAPSHOT_BASE_BYTES = 512;
const ATTRIBUTE_ENTRY_BYTES = 64;

function countKeys(value) {
  return value && typeof value === "object" ? Object.keys(value).length : 0;
}

function approxFitSnapshotBytes(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return 0;
  return SNAPSHOT_BASE_BYTES + ATTRIBUTE_ENTRY_BYTES * (
    countKeys(snapshot.moduleAttributes) +
    countKeys(snapshot.chargeAttributes) +
    countKeys(snapshot.shipModifierAttributes));
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = toInt(value, 0);
  return numeric > 0 ? numeric : fallback;
}

function normalizeFamily(value, fallback = "ore") {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized || fallback;
}

// Give every module a slot flag of its own, in place. Charges are matched by flag,
// so no flag is used twice. The flags the fit authors go first, whatever the order
// of the modules; each other module then takes the next free slot. No hull has more
// slots than SLOT_FLAGS lists; a longer list keeps unique flags past the last slot.
function assignSlotFlags(fittedItems) {
  const used = new Set();
  const unplaced = fittedItems.filter((module) => {
    if (module.flagID <= 0 || used.has(module.flagID)) return true;
    used.add(module.flagID);
    return false;
  });
  const free = SLOT_FLAGS.filter((flagID) => !used.has(flagID));
  let overflow = Math.max(SLOT_FLAGS.at(-1), ...used);
  for (const module of unplaced) module.flagID = free.shift() ?? (overflow += 1);
}

// Rebuild a fit as Dogma items, so the same snapshot builder the live scene
// uses can be pointed at a miner that is not in space.
//
// `modules` is the authored loadout shape -- `[{ typeID, quantity }]` -- which
// is what `npcData.getNpcLoadout` hands back.
function buildOffGridLoadout(options = {}) {
  const shipTypeID = toPositiveInt(options.shipTypeID, 0);
  const resolveItemByTypeID = typeof options.resolveItemByTypeID === "function"
    ? options.resolveItemByTypeID
    : () => null;
  const fittedItems = [];
  let itemNumber = FIRST_MODULE_PSEUDO_ITEM_ID;
  for (const entry of Array.isArray(options.modules) ? options.modules : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    const quantity = Math.max(0, toInt(entry && entry.quantity, 0));
    if (typeID <= 0) {
      continue;
    }
    const moduleType = resolveItemByTypeID(typeID) || {};
    for (let index = 0; index < quantity; index += 1) {
      fittedItems.push({
        itemID: -itemNumber,
        typeID,
        itemName: String(moduleType.name || moduleType.typeName || ""),
        // A LocationGroupModifier is filtered on the target's groupID -- a
        // mining upgrade bonusing "Strip Miner" reaches nothing when the
        // pseudo-module says which group it is not in. Carrying the real group
        // and category is what makes the reconstructed fit agree with the
        // fitted one rather than merely resemble it.
        groupID: toPositiveInt(moduleType.groupID, 0),
        categoryID: toPositiveInt(moduleType.categoryID, 0),
        quantity: 1,
        stacksize: 1,
        singleton: 1,
        flagID: toPositiveInt(entry.flagIDs?.[index] ?? entry.flagID, 0),
        online: true,
      });
      itemNumber += 1;
    }
  }
  assignSlotFlags(fittedItems);
  const charges = [];
  for (const module of fittedItems) {
    const binding = (options.charges || []).find(entry => {
      const flags = entry.moduleFlagIDs || (entry.moduleFlagID ? [entry.moduleFlagID] : []);
      const types = entry.moduleTypeIDs || (entry.moduleTypeID ? [entry.moduleTypeID] : []);
      return (flags.length || types.length) && (!flags.length || flags.includes(module.flagID)) &&
        (!types.length || types.includes(module.typeID));
    });
    if (!binding) continue;
    const typeID = toPositiveInt(binding.typeID, 0);
    if (!typeID) continue;
    charges.push({ itemID: -itemNumber++, typeID, flagID: module.flagID,
      quantity: toPositiveInt(binding.quantityPerModule, 1), stacksize: toPositiveInt(binding.quantityPerModule, 1),
      singleton: 0, categoryID: 8, locationID: SHIP_PSEUDO_ITEM_ID });
  }
  return {
    shipItem: {
      itemID: SHIP_PSEUDO_ITEM_ID,
      typeID: shipTypeID,
      quantity: 1,
      stacksize: 1,
      singleton: 1,
    },
    fittedItems,
    charges,
  };
}

// b35: a hull whose mining hold does not resolve used to mine with NO limit (capacity 0 meant unlimited).
// The fallback is the smallest sane mining hold: a Venture's ore hold, 5,000 m3 (INFERRED from stock EVE
// ship data; the smallest mining hull). Mining goes on, capped; one warning per hull type.
const FALLBACK_HOLD_CAPACITY_M3 = 5_000;

function createMiningOffGridCycleService(dependencies = {}) {
  const warnedUnknownHold = new Set();
  const warnUnknownHold = (shipTypeID) => {
    const key = String(Number(shipTypeID) || 0);
    if (warnedUnknownHold.has(key)) return;
    warnedUnknownHold.add(key);
    const message = `[MiningHold] mining hold unknown for type ${key}, using fallback ${FALLBACK_HOLD_CAPACITY_M3} m3`;
    if (typeof dependencies.warn === "function") dependencies.warn(message);
    else require(path.join(__dirname, "../../utils/logger")).warn(message);
  };
  const buildMiningModuleSnapshot = dependencies.buildMiningModuleSnapshot;
  if (typeof buildMiningModuleSnapshot !== "function") {
    throw new Error("A mining module snapshot builder is required.");
  }
  const resolveItemByTypeID = typeof dependencies.resolveItemByTypeID === "function"
    ? dependencies.resolveItemByTypeID
    : () => null;
  const matchesTypeList = dependencies.matchesTypeList || ((item, listID) =>
    require("../inventory/typeListAuthority").matchesTypeList(item, listID));
  const isResourceAvailable = dependencies.isResourceAvailable || (() => true);
  // LU order 23 / item 34 (b30.4): an optional ore gate, (moduleTypeID, oreTypeID) -> boolean. The
  // Living Universe passes one for its faction pilots (_secondary/deepCoreOreGate: Mercoxit needs a
  // deep-core module); player corporations and mining missions build their own service without it.
  const oreGate = typeof dependencies.oreGate === "function" ? dependencies.oreGate : null;
  const oreGateAllows = (snapshot, state) => !oreGate || state?.yieldKind !== "ore" ||
    oreGate(toPositiveInt(snapshot?.moduleTypeID, 0), toPositiveInt(state.yieldTypeID, 0)) === true;
  const loadedCompatible = (snapshot, state) => oreGateAllows(snapshot, state) &&
    isCrystalTargetCompatibleWithYield(snapshot, state, matchesTypeList);
  // LU F2b: given a crystal chooser (the Living Universe passes one, for its pilots), a crystal
  // module loads the crystal that mines the rock's ore, or none
  // (_secondary/miningCrystalForOre), so it is compatible with whatever ore it is pointed at.
  // Without one the fit's crystal is all there is, as before.
  const crystalChoice = dependencies.crystalForOre || null;
  const compatible = (snapshot, state) => loadedCompatible(
    typeof snapshot?.crystalForOre === "function" && state?.yieldKind === "ore"
      ? snapshot.crystalForOre(state.yieldTypeID) || snapshot : snapshot, state);
  const readPersistedSystemEntities =
    typeof dependencies.readPersistedSystemEntities === "function"
      ? dependencies.readPersistedSystemEntities
      : () => ({});
  const ensurePersistedAsteroidBaselines =
    typeof dependencies.ensurePersistedAsteroidBaselines === "function"
      ? dependencies.ensurePersistedAsteroidBaselines
      : null;
  const computeMiningCycleOutcome =
    typeof dependencies.computeMiningCycleOutcome === "function"
      ? dependencies.computeMiningCycleOutcome
      : defaultComputeMiningCycleOutcome;
  const resolveCargoCapacityM3 =
    typeof dependencies.resolveCargoCapacityM3 === "function"
      ? dependencies.resolveCargoCapacityM3
      : null;
  // Injected rather than required, for the same reason the module builder is:
  // this file must stay runnable from a test with nothing behind it. A service
  // built without it simply has no drone channel, which is what every caller
  // that does not fly mining drones wants anyway.
  const buildOffGridDroneMiningSnapshots =
    typeof dependencies.buildOffGridDroneMiningSnapshots === "function"
      ? dependencies.buildOffGridDroneMiningSnapshots
      : null;
  const fitSnapshotCache = dependencies.cacheFitSnapshots === true ? new Map() : null;
  const fitSnapshotStats = { hits: 0, misses: 0, clears: 0, bytes: 0 };
  function clearFitSnapshots() {
    fitSnapshotCache.clear();
    fitSnapshotStats.bytes = 0;
    fitSnapshotStats.clears += 1;
  }

  // The complete inputs of a fit's channels: a refit, a crystal or drone change, a
  // skill level or another resource family is another key. Skills are keyed by
  // the level the Dogma fit graph applies (dogma/evaluator/fitGraph.js skillLevel).
  function fitSnapshotKey(kind, options) {
    const skillMap = options.skillMap instanceof Map ? options.skillMap : null;
    const level = (skill) => Math.max(0, Math.trunc(Number(skill && typeof skill === "object"
      ? skill.effectiveSkillLevel ?? skill.trainedSkillLevel ?? skill.skillLevel
      : skill) || 0));
    const skills = skillMap
      ? [...skillMap].map(([typeID, skill]) => [Number(typeID), level(skill)])
        .sort((left, right) => left[0] - right[0])
      : [];
    return JSON.stringify([kind, toPositiveInt(options.shipTypeID, 0), normalizeFamily(options.resourceFamily),
      options.modules || null, kind === "modules" ? options.charges || null : options.droneBay || null, skills]);
  }

  // Each call gets its own array; the snapshots in it are shared and read only.
  function cachedFitSnapshots(kind, options, build) {
    if (!fitSnapshotCache) return build();
    const key = fitSnapshotKey(kind, options);
    let snapshots = fitSnapshotCache.get(key);
    if (snapshots) {
      fitSnapshotStats.hits += 1;
    } else {
      fitSnapshotStats.misses += 1;
      snapshots = build();
      const bytes = snapshots.reduce((sum, snapshot) => sum + approxFitSnapshotBytes(snapshot), 0);
      if (fitSnapshotCache.size >= FIT_SNAPSHOT_CACHE_LIMIT ||
        fitSnapshotStats.bytes + bytes > FIT_SNAPSHOT_CACHE_BYTES) {
        clearFitSnapshots();
      }
      fitSnapshotCache.set(key, snapshots);
      fitSnapshotStats.bytes += bytes;
    }
    return snapshots.slice();
  }

  // Every mining module on the fit, as the snapshot the cycle arithmetic wants.
  // Family-filtered, because a strip miner cannot work an ice chunk and an ice
  // harvester cannot work a roid, and the observed path refuses both.
  function buildOffGridModuleSnapshots(options = {}) {
    return cachedFitSnapshots("modules", options, () => buildOffGridModuleSnapshotsNow(options));
  }

  function buildOffGridModuleSnapshotsNow(options) {
    const resourceFamily = normalizeFamily(options.resourceFamily);
    const skillMap = options.skillMap instanceof Map ? options.skillMap : new Map();
    const { shipItem, fittedItems, charges } = buildOffGridLoadout({
      shipTypeID: options.shipTypeID,
      modules: options.modules,
      charges: options.charges,
      resolveItemByTypeID,
    });
    if (toPositiveInt(shipItem.typeID, 0) <= 0) {
      return [];
    }
    return fittedItems
      .map((moduleItem) => {
        const chargeItem = charges.find(charge => charge.flagID === moduleItem.flagID) || null;
        const build = loaded => buildMiningModuleSnapshot({
          shipItem,
          moduleItem,
          chargeItem: loaded,
          effectRecord: null,
          fittedItems,
          skillMap,
        });
        const snapshot = build(chargeItem);
        if (snapshot && chargeItem && crystalChoice && crystalChoice.isCrystal(chargeItem.typeID)) {
          // LU F2b: the same module with the crystal it loads for an ore (or none). The fit's
          // own crystal keeps this snapshot; another is built once per crystal type.
          const variants = new Map([[Number(chargeItem.typeID), snapshot]]);
          snapshot.crystalForOre = oreTypeID => {
            const pick = crystalChoice.crystalForOre(moduleItem.typeID, chargeItem.typeID, oreTypeID);
            if (!variants.has(pick)) {
              const variant = build(pick > 0 ? { ...chargeItem, typeID: pick } : null);
              variants.set(pick, variant);
              // A kept snapshot's variants count toward the cache's bytes.
              if (fitSnapshotCache) fitSnapshotStats.bytes += approxFitSnapshotBytes(variant);
            }
            return variants.get(pick);
          };
        }
        return snapshot;
      })
      .filter((snapshot) => snapshot && normalizeFamily(snapshot.family) === resourceFamily);
  }

  // The mining drones the same fit would have in space. An unobserved miner's
  // drones used to contribute nothing at all, so a drone-heavy fit produced
  // less off-grid than the same fit produced on a grid somebody was watching --
  // exactly the drift the off-grid path exists to prevent.
  //
  // They are cycle snapshots, not a separate yield model: they join the module
  // snapshots in one schedule and run through the same
  // `computeMiningCycleOutcome`, so a drone shares the roid and the hold with
  // the lasers rather than mining beside them.
  function buildOffGridDroneSnapshots(options = {}) {
    if (!buildOffGridDroneMiningSnapshots) {
      return [];
    }
    return cachedFitSnapshots("drones", options, () => buildOffGridDroneSnapshotsNow(options));
  }

  function buildOffGridDroneSnapshotsNow(options) {
    const resourceFamily = normalizeFamily(options.resourceFamily);
    const { shipItem, fittedItems } = buildOffGridLoadout({
      shipTypeID: options.shipTypeID,
      modules: options.modules,
      resolveItemByTypeID,
    });
    if (toPositiveInt(shipItem.typeID, 0) <= 0) {
      return [];
    }
    return buildOffGridDroneMiningSnapshots({
      shipItem,
      fittedItems,
      skillMap: options.skillMap instanceof Map ? options.skillMap : new Map(),
      droneBay: options.droneBay,
      resourceFamily,
    }) || [];
  }

  // Every mining channel the fit has: its lasers and its drones, in one list.
  function buildOffGridYieldSnapshots(options = {}) {
    return [
      ...buildOffGridModuleSnapshots(options),
      ...buildOffGridDroneSnapshots(options),
    ];
  }

  // The system's mineables, with no scene. Persisted state is the authority on
  // what is left; the baseline seeder is what puts a never-visited system's
  // roids there in the first place, derived from the same deterministic
  // generator a live scene would use.
  function listOffGridMineables(options = {}) {
    const systemID = toPositiveInt(options.systemID, 0);
    if (systemID <= 0) {
      return [];
    }
    const beltID = toPositiveInt(options.beltID, 0);
    const resourceFamily = normalizeFamily(options.resourceFamily);
    const yieldTypeIDs = new Set(
      (Array.isArray(options.yieldTypeIDs) ? options.yieldTypeIDs : [])
        .map((entry) => toPositiveInt(entry, 0))
        .filter((entry) => entry > 0),
    );
    if (ensurePersistedAsteroidBaselines && options.seedBaselines !== false) {
      const seeded = ensurePersistedAsteroidBaselines(systemID, {
        beltIDs: beltID > 0 ? [beltID] : undefined,
        nowMs: options.nowMs,
      });
      if (seeded?.success === false) return [];
    }
    return Object.values(readPersistedSystemEntities(systemID) || {})
      .filter((state) => (
        state &&
        isResourceAvailable(systemID, state) &&
        toPositiveInt(state.remainingQuantity, 0) > 0 &&
        (beltID <= 0 || toPositiveInt(state.beltID, 0) === beltID) &&
        normalizeFamily(state.yieldKind) === resourceFamily &&
        (yieldTypeIDs.size <= 0 || yieldTypeIDs.has(toPositiveInt(state.yieldTypeID, 0)))
      ))
      .map((state) => ({
        entityID: toPositiveInt(state.entityID, 0),
        beltID: toPositiveInt(state.beltID, 0),
        yieldTypeID: toPositiveInt(state.yieldTypeID, 0),
        yieldKind: normalizeFamily(state.yieldKind),
        unitVolume: Math.max(0.000001, toFiniteNumber(state.unitVolume, 1)),
        remainingQuantity: toPositiveInt(state.remainingQuantity, 0),
      }))
      .filter((state) => state.entityID > 0 && state.yieldTypeID > 0)
      .sort((left, right) => left.entityID - right.entityID);
  }

  // Run the cycles an unobserved miner would have run over `elapsedMs`.
  //
  // Modules are interleaved in time order rather than run one module to
  // exhaustion, because a hold that fills mid-run must stop the cycle that was
  // actually next -- which is what a live tick does.
  function runOffGridMiningCycles(options = {}) {
    const snapshots = (Array.isArray(options.snapshots) ? options.snapshots : [])
      .filter((snapshot) => snapshot && toFiniteNumber(snapshot.miningAmountM3, 0) > 0);
    const mineables = (Array.isArray(options.mineables) ? options.mineables : [])
      .map((state) => ({ ...state }));
    const elapsedMs = Math.max(0, toFiniteNumber(options.elapsedMs, 0));
    const cycleTimeMultiplier = Math.max(
      0.1,
      toFiniteNumber(options.cycleTimeMultiplier, 1),
    );
    const maxCycles = Math.max(
      1,
      toInt(options.maxCycles, DEFAULT_MAX_CYCLES_PER_RUN),
    );
    let capacityM3 = Math.max(0, toFiniteNumber(options.capacityM3, 0));
    const capacityFallback = !(capacityM3 > 0);
    if (capacityFallback) {
      capacityM3 = FALLBACK_HOLD_CAPACITY_M3;
      warnUnknownHold(options.shipTypeID);
    }
    const efficiency = Math.min(1, Math.max(0, toFiniteNumber(options.efficiency, 1)));
    let holdVolumeM3 = Math.max(0, toFiniteNumber(options.holdVolumeM3, 0));

    const empty = {
      cyclesRun: 0,
      elapsedMs,
      allocations: [],
      transferredByTypeID: {},
      wastedByTypeID: {},
      transferredVolumeM3: 0,
      // What the belt looks like after this run. A caller with several miners on
      // one belt chains them through this, so two ships cannot mine the same
      // units and then both be credited for them.
      mineables,
      stopReason: null,
    };
    if (snapshots.length <= 0) {
      return { ...empty, stopReason: "module" };
    }
    if (mineables.length <= 0) {
      return { ...empty, stopReason: "target" };
    }
    if (elapsedMs <= 0) {
      return { ...empty, stopReason: "cycle" };
    }

    // One entry per cycle each module would have completed, in the order they
    // would have completed them.
    const schedule = [];
    for (const snapshot of snapshots) {
      const cycleDurationMs = Math.max(
        1,
        toFiniteNumber(snapshot.durationMs, 0) * (snapshot.drone ? 1 : cycleTimeMultiplier),
      );
      const cycles = Math.floor(elapsedMs / cycleDurationMs);
      const firstCycle = Math.floor(Math.max(0, toFiniteNumber(options.startElapsedMs, 0)) / cycleDurationMs) + 1;
      for (let index = firstCycle; index <= cycles && schedule.length <= maxCycles * 4; index += 1) {
        schedule.push({ atMs: index * cycleDurationMs, snapshot });
      }
    }
    if (schedule.length <= 0) {
      return { ...empty, stopReason: "cycle" };
    }
    schedule.sort((left, right) => (
      left.atMs - right.atMs ||
      toInt(left.snapshot.moduleID, 0) - toInt(right.snapshot.moduleID, 0)
    ));

    const perEntity = new Map();
    const transferredByTypeID = {};
    const wastedByTypeID = {};
    let cyclesRun = 0;
    let stopReason = null;
    let transferredVolumeM3 = 0;

    const selectTarget = require("../../_secondary/miningRemainderTarget").createMiningRemainderTarget({ compatible: loadedCompatible });
    // LU F2b: the crystal each module has loaded now, keyed by its fit snapshot (as on grid: the
    // loaded crystal's rocks first; with none left, the next rock in order and that ore's crystal).
    const loadedByModule = new Map();
    for (const entry of schedule.slice(0, maxCycles)) {
      const availableVolume = capacityM3 > 0
        ? Math.max(0, capacityM3 - holdVolumeM3) : Number.POSITIVE_INFINITY;
      let snapshot = loadedByModule.get(entry.snapshot) || entry.snapshot;
      let { target, capacityBlocked } = selectTarget(snapshot, mineables, availableVolume);
      if (!target && typeof entry.snapshot.crystalForOre === "function") {
        ({ target, capacityBlocked } = selectTarget({ ...snapshot, chargeTypeID: 0 }, mineables, availableVolume));
      }
      if (target && typeof entry.snapshot.crystalForOre === "function") {
        snapshot = entry.snapshot.crystalForOre(target.yieldTypeID) || snapshot;
        loadedByModule.set(entry.snapshot, snapshot);
      }
      if (!target) {
        stopReason = capacityBlocked ? "cargo" : mineables.some(state => state.remainingQuantity > 0) ? "crystal" : "target";
        if (stopReason === "cargo") break;
        if (stopReason === "target") break;
        continue;
      }
      // Unknown capacity means unknown, not unlimited -- the same judgement the
      // observed path makes for a hull whose hold does not resolve.
      const outcome = computeMiningCycleOutcome({
        snapshot,
        mineableState: target,
        availableVolume,
        efficiency,
        random: options.random,
        randomInt: options.randomInt,
      });
      if (!outcome.success) {
        stopReason = outcome.stopReason || "cycle";
        if (stopReason === "target") {
          target.remainingQuantity = 0;
          continue;
        }
        break;
      }

      cyclesRun += 1;
      target.remainingQuantity = Math.max(
        0,
        target.remainingQuantity - outcome.depletedQuantity,
      );
      holdVolumeM3 += outcome.transferredQuantity * outcome.unitVolume;
      transferredVolumeM3 += outcome.transferredQuantity * outcome.unitVolume;

      const existing = perEntity.get(target.entityID) || {
        entityID: target.entityID,
        yieldTypeID: target.yieldTypeID,
        unitVolume: target.unitVolume,
        depletedQuantity: 0,
        transferredQuantity: 0,
        wastedQuantity: 0,
      };
      existing.depletedQuantity += outcome.depletedQuantity;
      existing.transferredQuantity += outcome.transferredQuantity;
      existing.wastedQuantity += outcome.wastedQuantity;
      perEntity.set(target.entityID, existing);

      transferredByTypeID[target.yieldTypeID] =
        (transferredByTypeID[target.yieldTypeID] || 0) + outcome.transferredQuantity;
      wastedByTypeID[target.yieldTypeID] =
        (wastedByTypeID[target.yieldTypeID] || 0) + outcome.wastedQuantity;
    }

    return {
      cyclesRun,
      elapsedMs,
      // What the transaction must request: units that leave the roid, which is
      // transferred plus wasted. Crediting the requested quantity as ore would
      // credit the waste too.
      allocations: [...perEntity.values()]
        .filter((entry) => entry.depletedQuantity > 0)
        .map((entry) => ({
          entityID: entry.entityID,
          requestedQuantity: entry.depletedQuantity,
          transferredQuantity: entry.transferredQuantity,
          wastedQuantity: entry.wastedQuantity,
          yieldTypeID: entry.yieldTypeID,
          unitVolume: entry.unitVolume,
        }))
        .sort((left, right) => left.entityID - right.entityID),
      transferredByTypeID,
      wastedByTypeID,
      transferredVolumeM3,
      mineables,
      stopReason,
    };
  }

  // The whole off-grid duty in one call: fit in, ore out.
  function mineOffGrid(options = {}) {
    const snapshots = buildOffGridYieldSnapshots({
      shipTypeID: options.shipTypeID,
      modules: options.modules,
      charges: options.charges,
      droneBay: options.droneBay,
      skillMap: options.skillMap,
      resourceFamily: options.resourceFamily,
    });
    const mineables = Array.isArray(options.mineables)
      ? options.mineables
      : listOffGridMineables({
        systemID: options.systemID,
        beltID: options.beltID,
        resourceFamily: options.resourceFamily,
        yieldTypeIDs: options.yieldTypeIDs,
        nowMs: options.nowMs,
        seedBaselines: options.seedBaselines,
      });
    const capacityM3 = toFiniteNumber(options.capacityM3, 0) > 0
      ? toFiniteNumber(options.capacityM3, 0)
      : (resolveCargoCapacityM3
        ? Math.max(0, toFiniteNumber(resolveCargoCapacityM3(options.shipTypeID), 0))
        : 0);
    return {
      snapshots,
      mineables,
      capacityM3,
      ...runOffGridMiningCycles({
        snapshots,
        mineables,
        capacityM3,
        holdVolumeM3: options.holdVolumeM3,
        elapsedMs: options.elapsedMs,
        startElapsedMs: options.startElapsedMs,
        cycleTimeMultiplier: options.cycleTimeMultiplier,
        maxCycles: options.maxCycles,
        efficiency: options.efficiency,
        random: options.random,
        randomInt: options.randomInt,
      }),
    };
  }

  return {
    buildOffGridModuleSnapshots,
    buildOffGridDroneSnapshots,
    buildOffGridYieldSnapshots,
    listOffGridMineables,
    runOffGridMiningCycles,
    mineOffGrid,
    compatible,
    // null when the cache is off (a service built without cacheFitSnapshots).
    fitSnapshotCacheStats: () => (fitSnapshotCache ? { ...fitSnapshotStats, size: fitSnapshotCache.size } : null),
  };
}

module.exports = {
  FALLBACK_HOLD_CAPACITY_M3,
  DEFAULT_MAX_CYCLES_PER_RUN,
  FIT_SNAPSHOT_CACHE_LIMIT,
  FIT_SNAPSHOT_CACHE_BYTES,
  approxFitSnapshotBytes,
  buildOffGridLoadout,
  createMiningOffGridCycleService,
};
