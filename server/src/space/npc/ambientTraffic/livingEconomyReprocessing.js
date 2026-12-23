"use strict";
const { failItem, settleBatch } = require("../../../_secondary/economyFailureIsolation");
const refineryIdentity = require("../../../_secondary/refineryIdentity");
const { isPending } = require("../../../_secondary/persistencePending");

// The step that turns a corporation's ore into minerals.
//
// Ore used to be a dead end. Procurement bid for Veldspar up to a two-million
// unit target, custody deliveries credited raw ore onto the dock, and nothing
// in the economy ever consumed a unit of it: every manufacturing recipe wants
// minerals, minerals have no blueprint, and the only ore->mineral conversion in
// the tree fired on one path — a miner flight docking at a refinery. So a
// corporation could sit on two million Veldspar and a blocked Tritanium line at
// the same time, and no pulse stage would notice.
//
// This is that stage. It is deliberately demand-driven rather than periodic: it
// converts when a mineral is short and an ore that yields it is not, in whole
// portions, and only enough to cover the shortfall. Ore nobody needs stays ore,
// which is what keeps procurement's ore bidding honest instead of turning it
// into a mineral factory.
//
// **Where a corporation reprocesses.** At whichever station already holds the
// ore, at that station's own yield — not freighted to a designated refinery
// first. `demandCoverage` sizes production inputs regionally and the freight
// lane already hauls them to the producer as `production_input` cargo, so
// minerals made where the ore sits are picked up by the leg that already exists.
// Freighting the ore first would add a leg in front of that one and change
// nothing about who ends up carrying what to the line.
//
// **Why a run is a persisted record and not a calculation.** A conversion is a
// debit and a credit against the market daemon, and the two can disagree. The
// run freezes its content — station, ore, portions, yield, outputs — at
// planning, so every adjustment token it mints is stable and a retry replays
// rather than duplicates. The ore is debited first and the minerals credited
// after: a crash between them owes minerals against ore already consumed, which
// the next pulse pays, where the reverse order would hand out free minerals.

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const demandCoverage = require(path.join(__dirname, "./livingEconomyDemandCoverage"));
const refineEarmarks = require(path.join(__dirname, "./livingRefineEarmarks"));
const {
  bumpCollisionEpoch,
  identityErrorMessage,
  isIdentityCollision,
  makeAdjustmentID,
  quarantineConflict,
} = require(path.join(__dirname, "./livingEconomyStockAdjustmentIdentity"));

// An NPC station with no reprocessing figure of its own refines at the same
// 0.5 the character path falls back to (`DEFAULT_STATION_REPROCESSING_EFFICIENCY`).
const DEFAULT_STATION_YIELD = 0.5;
// Reprocessing (3385) and Reprocessing Efficiency (3389). The percentages are
// the published per-level bonuses; the ore-specific processing skills are
// deliberately not modelled, because the industrial workforce does not train
// them and inventing levels for them would be a second fiction.
const SKILL_REPROCESSING = 3385;
const SKILL_REPROCESSING_EFFICIENCY = 3389;
const REPROCESSING_BONUS_PER_LEVEL = 0.03;
const REPROCESSING_EFFICIENCY_BONUS_PER_LEVEL = 0.02;
// The same ceiling the old constant was clamped to. A refine that returned
// everything in the rock would make mining free.
const MAXIMUM_YIELD = 0.9;
// Three salted attempts on the credit side and the run stops asking, matching
// the mining deposit's bound. The debit side never salts — see settleRuns.
const COLLISION_SALT_LIMIT = 3;
// A run that has been settled this long is only taking up space.
const SETTLED_RETENTION_MS = 60 * 60 * 1_000;
// Set-aside runs examined and released in one pulse, and release lines per start.
const RELEASE_LOOKS_PER_PULSE = 20;
const RELEASES_PER_PULSE = 5;
const RELEASE_LOG_LINES = 20;
// One look per loaded economy state, so once per server start.
const releaseLooks = new WeakMap();

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function skillLevel(pilot, skillTypeID) {
  return clamp(
    Math.trunc(toFiniteNumber(pilot && pilot.skills && pilot.skills[String(skillTypeID)], 0)),
    0,
    5,
  );
}

/**
 * What an NPC refine actually yields.
 *
 * This replaces a single config percent that did not know which station it was
 * standing in, who was doing the refining, or what was in the hopper. It is
 * the station's own base reprocessing figure, lifted by the refining pilot's
 * Reprocessing and Reprocessing Efficiency levels, scaled by the operator's
 * global multiplier and by mobilization, and capped.
 *
 * The result is frozen by every caller that mints a quantity-bearing
 * adjustment token from it. Nothing here may be re-derived at settlement.
 */
function resolveRefineryEfficiency(details = {}) {
  const stationBase = clamp(
    toFiniteNumber(details.stationBaseYield, DEFAULT_STATION_YIELD),
    0,
    1,
  );
  const pilot = details.pilot || null;
  const skillMultiplier =
    (1 + (REPROCESSING_BONUS_PER_LEVEL * skillLevel(pilot, SKILL_REPROCESSING))) *
    (1 + (
      REPROCESSING_EFFICIENCY_BONUS_PER_LEVEL *
      skillLevel(pilot, SKILL_REPROCESSING_EFFICIENCY)
    ));
  const globalMultiplier = Math.max(0, toFiniteNumber(details.globalMultiplier, 1));
  const base = clamp(stationBase * skillMultiplier * globalMultiplier, 0, MAXIMUM_YIELD);
  // War-footing refineries run hotter, the way the constant used to under
  // mobilization: the gap to the ceiling closes with the industry ramp.
  const ramp = clamp(toFiniteNumber(details.mobilizationRamp, 0), 0, 1);
  if (ramp <= 0) return base;
  return clamp(base + ((MAXIMUM_YIELD - base) * ramp), base, MAXIMUM_YIELD);
}

/**
 * Every mineral the region cannot cover for a production plan it has already
 * drawn up, as typeID -> units.
 *
 * `demandCoverage` sizes each input against what the region can supply the
 * producer (its own stock plus other stations' stock above their reserves, the
 * `regionalAvailableQuantity`), and an input whose requirement exceeds that is
 * exactly the one that
 * stamps a requirement `blocked_inputs`. That number is the shortfall worth
 * reprocessing for; the ones the region can already route are the hauler's job.
 */
function listMineralShortfalls(economyState, resourceScope) {
  const shortfalls = new Map();
  const byStation = new Map();
  shortfalls.stationShortfalls = byStation;
  for (const { demand } of demandCoverage.listPendingDemands(economyState)) {
    if (resourceScope && require("./livingFactionPlanning").scope(demand.corporationID) !== resourceScope) continue;
    for (const item of Array.isArray(demand.requirements) ? demand.requirements : []) {
      const supply = item && item.supply;
      const inputs = supply && Array.isArray(supply.inputRequirements)
        ? supply.inputRequirements
        : [];
      for (const input of inputs) {
        const typeID = toPositiveInt(input && input.typeID, 0);
        if (typeID <= 0) continue;
        const shortfall = Math.max(
          0,
          toPositiveInt(input.requiredQuantity, 0) -
            toPositiveInt(input.regionalAvailableQuantity, 0),
        );
        if (shortfall <= 0) continue;
        const good = catalog.getGood(typeID);
        if (!good || (!catalog.isMineralGood(good) && good.category !== "moon_material")) continue;
        shortfalls.set(typeID, toPositiveInt(shortfalls.get(typeID), 0) + shortfall);
        // Which producer station the plan was drawn up for, so the refined minerals
        // can be earmarked for it (livingRefineEarmarks).
        const producerStationID = toPositiveInt(supply && supply.producerStationID, 0);
        if (producerStationID > 0) {
          if (!byStation.has(typeID)) byStation.set(typeID, new Map());
          byStation.get(typeID).set(producerStationID, toPositiveInt(byStation.get(typeID).get(producerStationID), 0) + shortfall);
        }
      }
    }
  }
  return shortfalls;
}

// #254/#264 owner, 3 Oct 2026: "Refine all ore, including advanced and moon ore".
// Existing installed/direct-input jobs keep their exact custody below.
function isFactoryRefinableOre() { return true; }

// The six catalog ores. They live in `PROCUREMENT_GOODS` rather than `GOODS`,
// so this reads the union the rest of the economy prices and stocks against.
function listOreGoods() {
  return catalog.TRADE_GOODS.filter((good) => good.category === catalog.CATEGORY.ORE);
}

// Owner, 17 Oct 2026: all factions refine delivered ice at their authorized docks.
function listPirateIceGoods() {
  return catalog.TRADE_GOODS.filter((good) => good.category === catalog.CATEGORY.RAW_ICE);
}

/**
 * What one portion of an ore yields at a given efficiency, as
 * mineralTypeID -> units, alongside the portion size. Both come from
 * `services/reprocessing`, so there is one ore->mineral table in the tree.
 */
function describeOrePortion(reprocessing, oreTypeID, efficiency) {
  const profile = reprocessing && typeof reprocessing.getReprocessingProfile === "function"
    ? reprocessing.getReprocessingProfile(oreTypeID)
    : null;
  if (!profile) return null;
  const portionSize = Math.max(1, toPositiveInt(profile.portionSize, 1));
  const normalizedEfficiency = clamp(toFiniteNumber(efficiency, DEFAULT_STATION_YIELD), 0, 1);
  const perPortion = new Map();
  for (const material of reprocessing.getTypeMaterials(oreTypeID) || []) {
    const typeID = toPositiveInt(material && material.materialTypeID, 0);
    const quantity = toPositiveInt(material && material.quantity, 0);
    if (typeID <= 0 || quantity <= 0) continue;
    if (!catalog.getGood(typeID)) throw new Error(`UNREGISTERED_REFINING_OUTPUT:${typeID}`);
    perPortion.set(typeID, quantity * normalizedEfficiency);
  }
  if (perPortion.size <= 0) return null;
  return { portionSize, perPortion, efficiency: normalizedEfficiency };
}

/**
 * The outputs of a conversion, frozen at planning. Floored per mineral, the way
 * `buildNpcRefineryOutputs` floors, so the credited quantity is an integer that
 * a settlement replay reproduces exactly.
 */
function buildRunOutputs(portion, portions) {
  const runs = Math.max(0, Math.trunc(portions));
  const outputs = [];
  for (const [typeID, perPortion] of portion.perPortion.entries()) {
    const quantity = Math.floor(perPortion * runs);
    if (quantity <= 0) continue;
    outputs.push({
      typeID,
      typeName: catalog.getGood(typeID).name,
      quantity,
    });
  }
  return outputs.sort((left, right) => left.typeID - right.typeID);
}

function makeReprocessingAdjustmentID(run, leg, typeID) {
  const runID = String(run && run.runID || "unknown");
  const parts = [String(leg), toPositiveInt(typeID, 0)];
  const collisionEpoch = toPositiveInt(run && run.adjustmentCollisionEpoch, 0);
  if (leg === "mineral" && collisionEpoch > 0) parts.push(`r${collisionEpoch}`);
  return makeAdjustmentID(runID, ...parts);
}

function listPendingRuns(economyState) {
  return Object.values(economyState && economyState.reprocessingRuns || {})
    .filter((run) => String(run && run.status || "") === "pending")
    .sort((left, right) => (
      toFiniteNumber(left.createdAtMs, 0) - toFiniteNumber(right.createdAtMs, 0)
    ));
}

// Minerals a pending run has already promised but not yet credited. Counting
// them against the shortfall is what stops the stage planning the same
// conversion on every pulse until the first one settles.
function listPromisedMinerals(economyState, resourceScope) {
  const promised = new Map();
  for (const run of listPendingRuns(economyState)) {
    if (resourceScope && require("./livingFactionPlanning").scope(run.corporationID) !== resourceScope) continue;
    const credited = new Set(
      (Array.isArray(run.creditedTypeIDs) ? run.creditedTypeIDs : [])
        .map((value) => toPositiveInt(value, 0)),
    );
    for (const output of Array.isArray(run.outputs) ? run.outputs : []) {
      const typeID = toPositiveInt(output && output.typeID, 0);
      if (typeID <= 0 || credited.has(typeID) || refineryIdentity.isHeld(run, typeID)) continue;
      promised.set(
        typeID,
        toPositiveInt(promised.get(typeID), 0) + toPositiveInt(output.quantity, 0),
      );
    }
  }
  return promised;
}

// Ore a pending run has reserved but not yet debited, as station:type -> units.
function listReservedOre(economyState) {
  const reserved = new Map();
  for (const run of listPendingRuns(economyState)) {
    if (toFiniteNumber(run.oreDebitedAtMs, 0) > 0) continue;
    const key = require("./livingFactionPlanning").inventoryKey(run.stationID, run.corporationID, run.oreTypeID);
    reserved.set(key, toPositiveInt(reserved.get(key), 0) + toPositiveInt(run.oreUnits, 0));
  }
  return reserved;
}

function listProtectedOre(economyState) {
  const reserved = listReservedOre(economyState);
  for (const job of Object.values(economyState.industryJobs || {})) {
    if (job.status !== "reserving") continue;
    for (const input of job.inputs || []) {
      if (job.reservedInputTypeIDs?.includes(input.typeID) || catalog.getGood(input.typeID)?.category !== catalog.CATEGORY.ORE) continue;
      const id = require("./livingFactionPlanning").inventoryKey(job.stationID, job.corporationID, input.typeID);
      reserved.set(id, (reserved.get(id) || 0) + input.quantity);
    }
  }
  return reserved;
}

/**
 * Draw up the conversions this pulse should make.
 *
 * Cheapest ore first, measured as ISK of ore burned per unit of the short
 * mineral it delivers — a corporation short of Tritanium should be feeding
 * Veldspar into the hopper, not Kernite.
 */
async function planRuns(economyState, stockMap, dependencies = {}, nowMs = simNow()) {
  if (dependencies.factionScoped && !dependencies.resourceScope) {
    const created = [];
    const limit = Math.max(1, toPositiveInt(dependencies.maxRunsPerPulse, 8));
    const entries = [...require("./livingFactionPlanning").groups(dependencies.stations || [])];
    const start = Number(economyState.reprocessingFactionCursor || 0) % Math.max(1, entries.length);
    const groups = entries.slice(start).concat(entries.slice(0, start));
    const protectedOre = listProtectedOre(economyState);
    economyState.reprocessingFactionCursor = (start + 1) % Math.max(1, entries.length);
    // Every faction's actual jobs get their turn before any proactive top-up.
    // Reserve work shares the existing global run cap; it never displaces demand.
    for (const reserveOnly of [false, true]) {
    for (const [resourceScope, stations] of groups) {
      if (reserveOnly && !dependencies.refineAll && !dependencies.reserveShortfallsByScope?.has(resourceScope)) continue;
      try {
        if (created.length >= limit) break;
        // b30 econ pulse slices Part B: one faction group's planning, named (measure only,
        // no pause added), so a long `oreReprocessing.plan` slice shows whether a single
        // group's candidate sort and rank holds it.
        const planScope = () => planRuns(economyState, stockMap, {
          ...dependencies, resourceScope, stations, maxRunsPerPulse: limit - created.length,
          reserveOnly,
          refineAll: reserveOnly && dependencies.refineAll === true,
          protectedOre,
          workingShortfallsByScope: reserveOnly ? null : dependencies.workingShortfallsByScope,
          reserveShortfallsByScope: reserveOnly ? dependencies.reserveShortfallsByScope : null,
        }, nowMs);
        const scopeBudget = dependencies.workBudget;
        const batch = await (scopeBudget?.runStage ? scopeBudget.runStage("oreReprocessing.plan.scope", planScope) : planScope());
        created.push(...batch);
        for (const run of batch) {
          const key = require("./livingFactionPlanning").inventoryKey(run.stationID, run.corporationID, run.oreTypeID);
          protectedOre.set(key, (protectedOre.get(key) || 0) + run.oreUnits);
        }
      } catch (error) {
        failItem(economyState, "oreReprocessing", resourceScope, error, nowMs, dependencies.reportFailure || dependencies.workBudget?.reportFailure);
      }
    }
    }
    return created;
  }
  const getStockRow = dependencies.getStockRow;
  const reprocessing = dependencies.reprocessing;
  const workBudget = dependencies.workBudget || null;
  const maxRuns = Math.max(1, toPositiveInt(dependencies.maxRunsPerPulse, 8));
  const resolveEfficiency = typeof dependencies.resolveEfficiency === "function"
    ? dependencies.resolveEfficiency
    : () => DEFAULT_STATION_YIELD;
  if (typeof getStockRow !== "function" || !reprocessing) return [];
  if (!economyState.reprocessingRuns || typeof economyState.reprocessingRuns !== "object") {
    economyState.reprocessingRuns = {};
  }

  // Replacement bills, ordinary manufacturing, working buffers, then stockpiles.
  const shortfalls = listMineralShortfalls(economyState, dependencies.resourceScope);
  const stockShortfalls = new Map(
    dependencies.stockShortfallsByScope instanceof Map
      ? dependencies.stockShortfallsByScope.get(dependencies.resourceScope) || []
      : [],
  );
  const reserveShortfalls = new Map(dependencies.reserveShortfallsByScope?.get(dependencies.resourceScope) || []);
  const workingShortfalls = new Map(dependencies.workingShortfallsByScope?.get(dependencies.resourceScope) || []);
  const allOre = dependencies.refineAll ? new Map([[0, Number.MAX_SAFE_INTEGER]]) : new Map();
  const ranks = [shortfalls, stockShortfalls, workingShortfalls, reserveShortfalls, allOre];
  const planningRanks = dependencies.reserveOnly ? [reserveShortfalls, allOre] : ranks;
  if (planningRanks.every(rank => rank.size <= 0)) return [];
  const promised = listPromisedMinerals(economyState, dependencies.resourceScope);
  for (const [typeID, units] of promised.entries()) {
    // Minerals a pending run has already promised count once: against replacement
    // first, then against what is left of the stock request.
    let left = units;
    for (const rank of ranks) {
      const used = Math.min(left, rank.get(typeID) || 0);
      left -= used;
      const remaining = (rank.get(typeID) || 0) - used;
      if (remaining > 0) rank.set(typeID, remaining);
      else rank.delete(typeID);
    }
  }
  if (planningRanks.every(rank => rank.size <= 0)) return [];
  // Who asked, per mineral, for each rank; less what pending runs already earmarked
  // for them. A run's refined output is earmarked for these stations in order.
  const cloneByStation = (source) => {
    const copy = new Map();
    for (const [typeID, stations] of source instanceof Map ? source : []) copy.set(typeID, new Map(stations));
    return copy;
  };
  const attribution = new Map([
    [shortfalls, cloneByStation(shortfalls.stationShortfalls)],
    [stockShortfalls, cloneByStation(
      dependencies.stockShortfallsByScope instanceof Map
        ? (dependencies.stockShortfallsByScope.get(dependencies.resourceScope) || {}).stationShortfalls
        : null,
    )],
    [reserveShortfalls, cloneByStation(dependencies.reserveShortfallsByScope?.get(dependencies.resourceScope)?.stationShortfalls)],
    [workingShortfalls, cloneByStation(dependencies.workingShortfallsByScope?.get(dependencies.resourceScope)?.stationShortfalls)],
    [allOre, new Map()],
  ]);
  for (const byType of attribution.values()) {
    for (const [typeID, stations] of byType) {
      for (const [stationID, quantity] of stations) {
        const left = quantity - refineEarmarks.pendingFor(economyState, stationID, typeID);
        if (left > 0) stations.set(stationID, left);
        else stations.delete(stationID);
      }
    }
  }
  const wantedMinerals = new Set(planningRanks.flatMap(rank => [...rank.keys()]));

  const reservedOre = dependencies.protectedOre || listProtectedOre(economyState);
  const oreGoods = listOreGoods();
  const refinableGoods = oreGoods.concat(listPirateIceGoods());
  // Yield varies by station, so the portion table is resolved per station
  // rather than once: the same ore is worth different amounts in different
  // hands, which is the whole point of the yield calculation.
  const candidates = [];
  let scanned = 0;
  // Injected rather than read off the catalog, because `catalog.STATIONS` is a
  // memoized getter that loads the whole static universe on first read — the
  // stage takes what the pulse already has, and a test hands it three docks.
  const stations = Array.isArray(dependencies.stations)
    ? dependencies.stations
    : catalog.STATIONS;
  for (const station of stations) {
    try {
      const efficiency = resolveEfficiency(station.stationID);
      for (const ore of refinableGoods) {
        try {
          // Owner #254 decision 9: refine all delivered ore, including moon
          // grades, while preserving the exact raw inputs of saved jobs below.
          if (!isFactoryRefinableOre(ore.typeID,
            require("./factionProductionOwners").getEmployer(station.corporationID)?.pirate === true)) continue;
          scanned += 1;
          if (workBudget && scanned % 128 === 0) await workBudget.checkpoint();
          const reservedKey = require("./livingFactionPlanning").inventoryKey(station.stationID, station.corporationID, ore.typeID);
          const available = Math.max(
            0,
            toPositiveInt(getStockRow(stockMap, station.stationID, ore.typeID, station.corporationID).quantity, 0) -
              toPositiveInt(reservedOre.get(reservedKey), 0),
          );
          if (available <= 0) continue;
          const portion = describeOrePortion(reprocessing, ore.typeID, efficiency);
          if (!portion) continue;
          const availablePortions = Math.floor(available / portion.portionSize);
          if (availablePortions <= 0) continue;
          if (dependencies.refineAll) candidates.push({ station, ore, portion, availablePortions,
            mineralTypeID: 0, perPortion: 1, unitCost: 0 });
          for (const [mineralTypeID, perPortion] of portion.perPortion.entries()) {
            if (!wantedMinerals.has(mineralTypeID) || perPortion <= 0) continue;
            candidates.push({
              station,
              ore,
              portion,
              availablePortions,
              mineralTypeID,
              perPortion,
              // ISK of ore burned per unit of the short mineral delivered.
              unitCost: (toFiniteNumber(ore.priceAnchor, 0) * portion.portionSize) / perPortion,
            });
          }
        } catch (error) {
          failItem(economyState, "oreReprocessing", { stationID: station.stationID, typeID: ore.typeID }, error, nowMs, dependencies.reportFailure || dependencies.workBudget?.reportFailure);
        }
      }
    } catch (error) {
      failItem(economyState, "oreReprocessing", station, error, nowMs, dependencies.reportFailure || dependencies.workBudget?.reportFailure);
    }
  }
  // Ore on the requesting factory's own dock comes first: refined there it needs no
  // freight at all. Otherwise cheapest ore first, as before.
  const asksAt = (candidate) => [...attribution.values()].some((byType) =>
    (byType.get(candidate.mineralTypeID) || new Map()).has(Number(candidate.station.stationID))) ? 1 : 0;
  candidates.sort((left, right) => (
    asksAt(right) - asksAt(left) ||
    left.unitCost - right.unitCost ||
    Number(left.station.stationID) - Number(right.station.stationID) ||
    Number(left.ore.typeID) - Number(right.ore.typeID)
  ));

  const created = [];
  const consumedPortions = new Map();
  for (const rank of planningRanks) {
  for (const candidate of candidates) {
    try {
      if (created.length >= maxRuns) break;
      const outstanding = toPositiveInt(rank.get(candidate.mineralTypeID), 0);
      if (outstanding <= 0) continue;
      const consumedKey = require("./livingFactionPlanning").inventoryKey(candidate.station.stationID, candidate.station.corporationID, candidate.ore.typeID);
      let remainingPortions =
        candidate.availablePortions - toPositiveInt(consumedPortions.get(consumedKey), 0);
      if (rank === reserveShortfalls && !dependencies.refineAll) {
        // Keep the raw ore shelf too. Actual jobs may use it immediately;
        // proactive conversion uses only the part above the shared keep target.
        const rawTarget = (dependencies.keepTarget || require("./livingLendableStock").keepTarget)(candidate.station, candidate.ore.typeID);
        remainingPortions = Math.max(0, remainingPortions - Math.ceil(rawTarget / candidate.portion.portionSize));
      }
      if (remainingPortions <= 0) continue;
      const portions = Math.min(
        remainingPortions,
        Math.ceil(outstanding / candidate.perPortion),
      );
      if (portions <= 0) continue;
      const outputs = buildRunOutputs(candidate.portion, portions);
      if (outputs.length <= 0) continue;
      consumedPortions.set(
        consumedKey,
        toPositiveInt(consumedPortions.get(consumedKey), 0) + portions,
      );
      // Every mineral this conversion yields counts against its own shortfall,
      // not just the one that justified it. Reprocessing Veldspar for Tritanium
      // lands Pyerite too, and pretending otherwise plans the Pyerite twice.
      // A run made for replacement also lands minerals the stock request wanted, so
      // its outputs are spent against the replacement shortfall first and the stock
      // one second; a run made for stock only ever touches the stock shortfall.
      const marks = [];
      for (const output of outputs) {
        let left = output.quantity;
        for (const target of ranks.slice(ranks.indexOf(rank))) {
          const remaining = toPositiveInt(target.get(output.typeID), 0);
          if (remaining <= 0) continue;
          const used = Math.min(left, remaining);
          left -= used;
          // The units spent on a request that stands at another station are earmarked
          // for that station: they are credited here, at the dock, and freight carries
          // them on (a run at the factory itself needs no earmark).
          let toAttribute = used;
          const askers = attribution.get(target).get(output.typeID);
          for (const [askerStationID, asked] of askers || []) {
            if (toAttribute <= 0) break;
            const share = Math.min(toAttribute, asked);
            toAttribute -= share;
            if (asked - share > 0) askers.set(askerStationID, asked - share);
            else askers.delete(askerStationID);
            if (Number(askerStationID) !== Number(candidate.station.stationID)) {
              const existing = marks.find((mark) => mark.stationID === Number(askerStationID) && mark.typeID === output.typeID);
              if (existing) existing.quantity += share;
              else marks.push({ stationID: Number(askerStationID), typeID: output.typeID, quantity: share });
            }
          }
          if (remaining - used > 0) target.set(output.typeID, remaining - used);
          else target.delete(output.typeID);
        }
      }
      const runNumber = Math.max(1, toPositiveInt(economyState.nextReprocessingRunNumber, 1));
      if (!Number.isSafeInteger(runNumber) || runNumber >= Number.MAX_SAFE_INTEGER) throw Error("REFINERY_RUN_NUMBER_EXHAUSTED");
      economyState.nextReprocessingRunNumber = runNumber + 1;
      const pilot = dependencies.getPilot
        ? dependencies.getPilot(candidate.station.stationID)
        : null;
      const run = {
        runID: `LER-REPRO-${String(runNumber).padStart(6, "0")}`,
        status: "pending",
        corporationID: candidate.station.corporationID,
        stationID: candidate.station.stationID,
        stationName: String(candidate.station.name || candidate.station.stationID),
        oreTypeID: candidate.ore.typeID,
        oreTypeName: String(candidate.ore.name || candidate.ore.typeID),
        orePortions: portions,
        oreUnits: portions * candidate.portion.portionSize,
        // Frozen here, never re-derived: the credit tokens carry no quantity, so
        // a settlement replay at a different yield would collide at the daemon.
        efficiency: candidate.portion.efficiency,
        pilotID: toPositiveInt(pilot && pilot.pilotID, 0),
        pilotName: String(pilot && pilot.name || ""),
        reason: rank === allOre ? "refine-all-delivered-ore" : `mineral-shortfall-${candidate.mineralTypeID}`,
        outputs,
        earmarks: marks,
        oreDebitedAtMs: 0,
        creditedTypeIDs: [],
        createdAtMs: nowMs,
        lastUpdatedAtMs: nowMs,
        lastError: null,
      };
      economyState.reprocessingRuns[run.runID] = run;
      economyState.metrics.oreReprocessingRunsPlanned =
        toFiniteNumber(economyState.metrics.oreReprocessingRunsPlanned, 0) + 1;
      created.push(run);
      if (typeof dependencies.addEvent === "function") {
        dependencies.addEvent("ore_reprocessing_planned", null, {
          runID: run.runID,
          stationID: run.stationID,
          oreTypeID: run.oreTypeID,
          oreUnits: run.oreUnits,
          efficiency: run.efficiency,
          mineralTypeID: candidate.mineralTypeID,
        }, nowMs);
      }

    } catch (error) {
      failItem(economyState, "oreReprocessing", candidate, error, nowMs, dependencies.reportFailure || workBudget?.reportFailure);
    }
  }
  }
  return created;
}

function quarantineRun(economyState, run, lastError, nowMs, addEvent) {
  quarantineConflict(run, nowMs, {
    lastError: lastError || "ore-reprocessing-adjustment-identity-conflict",
    metrics: economyState.metrics,
    metric: "oreReprocessingRunsQuarantined",
  });
  if (typeof addEvent === "function") {
    addEvent("ore_reprocessing_conflict", null, {
      runID: run.runID,
      stationID: run.stationID,
      oreTypeID: run.oreTypeID,
      oreDebited: toFiniteNumber(run.oreDebitedAtMs, 0) > 0,
      lastError: run.lastError,
    }, nowMs);
  }
}

/**
 * Move the pending runs one step: debit the ore, then credit the minerals.
 *
 * The two legs never share a batch. A run whose ore has not been consumed owes
 * nothing, so a token clash there is answered by quarantining it and letting
 * the next pulse plan a fresh run under a new ID — salting a debit would
 * destroy the ore twice. Faction credits use a correction bound to the proven
 * debit and frozen output, checkpointed by the stock adapter before credit.
 * The older market-only collision policy retains its bounded retries.
 */
async function settleRuns(economyState, stockMap, dependencies = {}, nowMs = simNow()) {
  // `adjustStocks`, not `submitAdjustments`. This module was the only caller
  // spelling the batch stock seam a third way -- salvage and industry both said
  // `adjustStocks` for the identical function -- so a reader comparing three
  // stages saw three concepts where there was one. The old name is still accepted
  // below because the verify scripts and this module's own tests pass it, and
  // renaming those is a separate edit from renaming the seam.
  const adjustStocks = typeof dependencies.adjustStocks === "function"
    ? dependencies.adjustStocks
    : dependencies.submitAdjustments;
  const getStation = dependencies.getStation || catalog.getStation;
  const addEvent = dependencies.addEvent;
  const workBudget = dependencies.workBudget || null;
  if (typeof adjustStocks !== "function") return;

  const pending = listPendingRuns(economyState);
  if (pending.length <= 0) return;

  const debits = [];
  const credits = [];
  const touched = new Set();
  // Set by the first custody read that finds a save still owed: no more reads this pulse.
  let custodyPending = false;
  for (const run of pending) {
    try {
      if (workBudget) await workBudget.checkpoint();
      const station = getStation(run.stationID);
      if (!station) {
        run.lastError = "station-missing";
        run.lastUpdatedAtMs = nowMs;
        continue;
      }
      const ore = catalog.getGood(run.oreTypeID);
      if (!ore) {
        run.lastError = "ore-good-missing";
        run.lastUpdatedAtMs = nowMs;
        continue;
      }
      if (toFiniteNumber(run.oreDebitedAtMs, 0) <= 0) {
        debits.push({
          run,
          adjustment: {
            adjustmentID: makeReprocessingAdjustmentID(run, "ore", run.oreTypeID),
            corporationID: run.corporationID,
            station,
            good: ore,
            deltaQuantity: -run.oreUnits,
            reason: `Reprocessing feedstock ${run.runID}`,
            stockMap,
          },
        });
        continue;
      }
      if (custodyPending) continue;
      const credited = new Set(
        (Array.isArray(run.creditedTypeIDs) ? run.creditedTypeIDs : [])
          .map((value) => toPositiveInt(value, 0)),
      );
      // Custody decides before a token does: a lost flag or a mineral that may
      // already be delivered must not be paid again under a free token.
      const proof = dependencies.getReprocessingVerdicts?.(run);
      const byType = new Map((proof?.outputs || []).map((row) => [row.typeID, row]));
      const held = new Set();
      for (const output of Array.isArray(run.outputs) ? run.outputs : []) {
        if (credited.has(output.typeID)) continue;
        const known = byType.get(output.typeID);
        if (known?.verdict === "credited" && !known.replayable) {
          run.creditedTypeIDs = [...new Set([...(run.creditedTypeIDs || []), output.typeID])]
            .sort((left, right) => left - right);
          refineEarmarks.activate(economyState, run, output.typeID, nowMs);
          touched.add(run);
          continue;
        }
        if (known?.hold) {
          held.add(output.typeID);
          touched.add(run);
          continue;
        }
        const good = catalog.getGood(output.typeID);
        if (!good) continue;
        credits.push({
          run,
          output,
          adjustment: {
            adjustmentID: run.mineralCorrectionIDs?.[output.typeID] ||
              makeReprocessingAdjustmentID(run, "mineral", output.typeID),
            corporationID: run.corporationID,
            station,
            good,
            deltaQuantity: output.quantity,
            reason: `Reprocessing yield ${run.runID}`,
            stockMap,
          },
        });
      }
      refineryIdentity.hold(run, held);

    } catch (error) {
      if (isPending(error)) custodyPending = true;
      failItem(economyState, "oreReprocessing", run, error, nowMs, dependencies.reportFailure || workBudget?.reportFailure);
    }
  }

  if (debits.length > 0) {
    const byAdjustment = new Map(debits.map(entry => [entry.adjustment, entry.run]));
    const results = await settleBatch(debits.map(entry => entry.adjustment), adjustStocks,
      (entry, error) => failItem(economyState, "oreReprocessing", byAdjustment.get(entry), error, nowMs,
        dependencies.reportFailure || workBudget?.reportFailure), workBudget);
    for (let index = 0; index < debits.length; index += 1) {
      try {
        const { run } = debits[index];
        const result = results[index];
        run.lastUpdatedAtMs = nowMs;
        if (result && result.success) {
          run.oreDebitedAtMs = nowMs;
          run.lastError = null;
          economyState.metrics.oreUnitsReprocessed =
            toFiniteNumber(economyState.metrics.oreUnitsReprocessed, 0) + run.oreUnits;
          continue;
        }
        if (isIdentityCollision(result) || refineryIdentity.isFactionCollision(result)) {
          quarantineRun(
            economyState,
            run,
            identityErrorMessage(result) || "ore-reprocessing-debit-identity-conflict",
            nowMs,
            addEvent,
          );
          continue;
        }
        run.lastError = "ore-debit-deferred";
      } catch (error) {
        failItem(economyState, "oreReprocessing", debits[index].run, error, nowMs, dependencies.reportFailure || dependencies.workBudget?.reportFailure);
      }
    }
  }

  if (credits.length > 0 || touched.size > 0) {
    const byAdjustment = new Map(credits.map(entry => [entry.adjustment, entry.run]));
    const results = credits.length === 0 ? [] : await settleBatch(credits.map(entry => entry.adjustment), adjustStocks,
      (entry, error) => failItem(economyState, "oreReprocessing", byAdjustment.get(entry), error, nowMs,
        dependencies.reportFailure || workBudget?.reportFailure), workBudget);
    for (let index = 0; index < credits.length; index += 1) {
      try {
        const { run, output } = credits[index];
        const result = results[index];
        touched.add(run);
        run.lastUpdatedAtMs = nowMs;
        if (result && result.success) {
          run.creditedTypeIDs = [...new Set([
            ...(Array.isArray(run.creditedTypeIDs) ? run.creditedTypeIDs : []),
            output.typeID,
          ])]
            .sort((left, right) => left - right);
          economyState.metrics.mineralUnitsReprocessed =
            toFiniteNumber(economyState.metrics.mineralUnitsReprocessed, 0) + output.quantity;
          // Credited once (creditedTypeIDs now holds it): the request's share of this
          // output becomes earmark for freight.
          refineEarmarks.activate(economyState, run, output.typeID, nowMs);
          continue;
        }
        if (refineryIdentity.isFactionCollision(result)) {
          // A save still owed: no correction and no set-aside now; the run collides again.
          if (custodyPending) {
            run.lastError = "mineral-credit-deferred";
            continue;
          }
          // Only a different old credit plus this run's committed ore can
          // authorize a correction. Never salt a correction that itself clashes.
          const correction = !run.mineralCorrectionIDs?.[output.typeID] &&
            dependencies.getReprocessingCorrection?.(run, output, credits[index].adjustment.adjustmentID);
          if (correction) {
            (run.mineralCorrectionIDs ||= {})[output.typeID] = correction;
            run.lastError = "FACTION_TOKEN_COLLISION";
          } else {
            quarantineRun(economyState, run, "refinery-credit-debit-proof-conflict", nowMs, addEvent);
          }
          continue;
        }
        if (isIdentityCollision(result)) {
          run.collisionError = identityErrorMessage(result) ||
            "ore-reprocessing-credit-identity-conflict";
          continue;
        }
        run.lastError = "mineral-credit-deferred";
      } catch (error) {
        if (isPending(error)) custodyPending = true;
        failItem(economyState, "oreReprocessing", credits[index].run, error, nowMs, dependencies.reportFailure || dependencies.workBudget?.reportFailure);
      }
    }
    for (const run of touched) {
      try {
        const credited = new Set(run.creditedTypeIDs);
        if (run.outputs.every((output) => credited.has(output.typeID))) {
          run.status = "settled";
          run.settledAtMs = nowMs;
          run.lastError = null;
          delete run.collisionError;
          economyState.metrics.oreReprocessingRunsSettled =
            toFiniteNumber(economyState.metrics.oreReprocessingRunsSettled, 0) + 1;
          if (typeof addEvent === "function") {
            addEvent("ore_reprocessed", null, {
              runID: run.runID,
              stationID: run.stationID,
              oreTypeID: run.oreTypeID,
              oreUnits: run.oreUnits,
              efficiency: run.efficiency,
              mineralUnits: run.outputs.reduce((sum, output) => sum + output.quantity, 0),
            }, nowMs);
          }
          continue;
        }
        // Set aside only once nothing is left to try: one unprovable mineral must
        // not strand a provable one of the same run.
        if (run.outputs.every((output) => credited.has(output.typeID) || refineryIdentity.isHeld(run, output.typeID))) {
          quarantineRun(economyState, run, "refinery-credit-debit-proof-conflict", nowMs, addEvent);
          continue;
        }
        if (!run.collisionError) continue;
        const collisionError = run.collisionError;
        delete run.collisionError;
        if (toPositiveInt(run.adjustmentCollisionEpoch, 0) < COLLISION_SALT_LIMIT) {
          bumpCollisionEpoch(run, nowMs, {
            metrics: economyState.metrics,
            metric: "oreReprocessingAdjustmentCollisionRetries",
          });
          run.lastError = collisionError;
          continue;
        }
        quarantineRun(economyState, run, collisionError, nowMs, addEvent);
      } catch (error) {
        failItem(economyState, "oreReprocessing", run, error, nowMs, dependencies.reportFailure || dependencies.workBudget?.reportFailure);
      }
    }
  }
}

/**
 * Give a set-aside run back to settlement when custody proves a mineral is owed.
 *
 * Looked at once per loaded state. A run set aside again is not released again:
 * settlement holds every mineral it cannot pay, by the same verdicts, so after
 * the owed ones are paid (or cannot be) nothing reads as owed.
 */
async function releaseOwedRuns(economyState, dependencies = {}, nowMs = simNow()) {
  if (typeof dependencies.getReprocessingVerdicts !== "function") return;
  const runs = economyState.reprocessingRuns || {};
  let look = releaseLooks.get(economyState);
  if (!look) {
    look = { runIDs: Object.keys(runs).filter((id) => runs[id]?.status === "adjustment_conflict").sort(),
      next: 0, lines: 0 };
    releaseLooks.set(economyState, look);
  }
  const getStation = dependencies.getStation || catalog.getStation;
  const log = dependencies.log || require("../../../utils/logger");
  const workBudget = dependencies.workBudget || null;
  let looked = 0;
  let released = 0;
  while (look.next < look.runIDs.length && looked < RELEASE_LOOKS_PER_PULSE && released < RELEASES_PER_PULSE) {
    if (workBudget) await workBudget.checkpoint();
    const run = runs[look.runIDs[look.next]];
    try {
      const proof = run?.status === "adjustment_conflict" && dependencies.getReprocessingVerdicts(run);
      const credited = new Set(run?.creditedTypeIDs || []);
      const owed = proof ? proof.outputs.filter((row) => row.verdict === "owed" && !credited.has(row.typeID)) : [];
      if (owed.length > 0 && proof.dockUsable && getStation(run.stationID) && catalog.getGood(run.oreTypeID) &&
          owed.every((row) => catalog.getGood(row.typeID))) {
        const held = new Set(proof.outputs.filter((row) => row.hold && !credited.has(row.typeID))
          .map((row) => row.typeID));
        refineryIdentity.hold(run, held);
        run.status = "pending";
        run.lastError = null;
        delete run.collisionError;
        run.lastUpdatedAtMs = nowMs;
        released += 1;
        if (look.lines < RELEASE_LOG_LINES) {
          look.lines += 1;
          const units = (typeIDs) => run.outputs.filter((output) => typeIDs.has(output.typeID))
            .map((output) => `${output.quantity} x ${catalog.getGood(output.typeID)?.name || output.typeID}`)
            .join(", ");
          log.info(`[LivingEconomy] Refinery run ${run.runID} released at station ${run.stationID}: ` +
            `${units(new Set(owed.map((row) => row.typeID)))} is owed and will be paid` +
            `${held.size > 0 ? `; not provable ${units(held)}` : ""}.`);
        }
      }
    } catch (error) {
      // A save still owed: look at this run again next pulse.
      if (isPending(error)) return;
      failItem(economyState, "oreReprocessing", run, error, nowMs, dependencies.reportFailure || workBudget?.reportFailure);
    }
    look.next += 1;
    looked += 1;
  }
}

async function process(economyState, stockMap, dependencies = {}, nowMs = simNow()) {
  // b29 T2 item D step 3 (e): sub-step names only (measure first): the pulse telemetry
  // then says which part holds the 216 ms slice seen at 10k. No yield added.
  const budget = dependencies.workBudget;
  const step = (name, run) => budget?.runStage ? budget.runStage(`oreReprocessing.${name}`, run) : run();
  await step("prune", () => refineEarmarks.prune(economyState, nowMs));
  await step("release", () => releaseOwedRuns(economyState, dependencies, nowMs));
  await step("plan", () => planRuns(economyState, stockMap, dependencies, nowMs));
  await step("settle", () => settleRuns(economyState, stockMap, dependencies, nowMs));
}

function isPrunable(run, nowMs) {
  return String(run && run.status || "") === "settled" &&
    toFiniteNumber(run && run.settledAtMs, nowMs) < nowMs - SETTLED_RETENTION_MS;
}

// A pending run whose ore is gone this long without its minerals is worth showing
// (a dock that lost its permission keeps it open until the dock returns).
const ORE_WAITING_REPORT_MS = 60 * 60 * 1000;

function getStatus(economyState, nowMs = simNow()) {
  const byStatus = {};
  let oreTakenWaiting = 0;
  let pendingOreUnits = 0;
  let pendingMineralUnits = 0;
  for (const run of Object.values(economyState && economyState.reprocessingRuns || {})) {
    const status = String(run && run.status || "unknown");
    byStatus[status] = (byStatus[status] || 0) + 1;
    if (status !== "pending") continue;
    const debitedAtMs = toFiniteNumber(run.oreDebitedAtMs, 0);
    if (debitedAtMs > 0 && nowMs - debitedAtMs > ORE_WAITING_REPORT_MS) oreTakenWaiting += 1;
    pendingOreUnits += toPositiveInt(run.oreUnits, 0);
    const credited = new Set(run.creditedTypeIDs || []);
    for (const output of Array.isArray(run.outputs) ? run.outputs : []) {
      if (credited.has(output.typeID)) continue;
      pendingMineralUnits += toPositiveInt(output.quantity, 0);
    }
  }
  return { byStatus, oreTakenWaiting, pendingOreUnits, pendingMineralUnits };
}

module.exports = {
  isFactoryRefinableOre,
  COLLISION_SALT_LIMIT,
  DEFAULT_STATION_YIELD,
  MAXIMUM_YIELD,
  SETTLED_RETENTION_MS,
  SKILL_REPROCESSING,
  SKILL_REPROCESSING_EFFICIENCY,
  buildRunOutputs,
  describeOrePortion,
  getStatus,
  isPrunable,
  listMineralShortfalls,
  listOreGoods,
  listPendingRuns,
  listPromisedMinerals,
  makeReprocessingAdjustmentID,
  planRuns,
  process,
  releaseOwedRuns,
  RELEASE_LOG_LINES,
  RELEASE_LOOKS_PER_PULSE,
  RELEASES_PER_PULSE,
  resolveRefineryEfficiency,
  settleRuns,
};
