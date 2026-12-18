"use strict";
const { failItem } = require("../../../_secondary/economyFailureIsolation");

// The pull half of the loop: a manufacturing line blocked for want of a mineral
// asks somebody to go and mine the ore.
//
// The manufacturer's material request already worked. `demandCoverage` draws up
// a production plan, its shortfalls become `production_input` demand rows the
// freight lane hauls, and a shortfall that cannot be routed from anywhere in
// the region is stamped `blocked_inputs` / `PRODUCTION_INPUT_STOCK_EXHAUSTED`.
// That stamp was the moment somebody should have been sent mining, and nothing
// read it. The chain stopped at minerals: a plan short of Tritanium looked for
// Tritanium somewhere else, gave up, and recorded that it gave up. No step
// mapped Tritanium back to Veldspar.
//
// This is that step. It resolves the ores whose reprocessing output includes
// the missing mineral, sizes them at the corporation's own refining yield,
// picks the cheapest one that would cover the shortfall, and raises a mining
// demand for it.
//
// **It does not decide where.** `miningResourceIntelligence` is the mission
// authority's own locator and already answers "which systems carry Veldspar"
// off CCP's 24,071-row table, then strikes off the ones whose belts turn out
// empty. A demand names the ore and the reason; the authority names the system.
//
// **Mining is slow, and that is a policy, not an accident.** A shortfall the
// market can still rescue does not belong here — the freight lane and
// procurement answer in seconds and a mining trip answers in tens of minutes.
// A requirement only reaches this module once it has been blocked for
// `livingEconomyMiningDemandBlockedMinutes`, which is the difference between a
// line that is short right now and a line that is going to stay short.
//
// **Nothing has to be listening.** The mission layer is off by default
// (`xeve.miningMissions.miningMissionsEnabled`) and lives on the secondary
// seam, so the economy does not call it — it files a demand row and the mission
// service picks it up on its own tick and reports back through
// `resolveDemand`. A demand nobody collects is recorded, deduplicated and aged
// out exactly the same; it simply never acquires a mission ID. That is cheaper
// than gating the producer on the flag, it keeps core from reaching into
// `_secondary/`, and it means the record is already there to read when an
// operator turns the layer on.

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const demandCoverage = require(path.join(__dirname, "./livingEconomyDemandCoverage"));
const reprocessingStage = require(path.join(__dirname, "./livingEconomyReprocessing"));
const watchState = require(path.join(__dirname, "./livingEconomyMiningDemandWatch"));
const supplySizing = require("../../../_secondary/miningSupplySizing");

const MISSION_REASON = "manufacturing-material-requirement";
// The stock half carries its own reason so an operator reading a demand row can
// tell "this line is blocked" from "these shelves are thin" without diffing the
// quantities. Both are reasons the mission authority already accepts.
const STOCK_REASON = "corporation-stock-for-future-resale";
// A demand nobody acted on stops being true eventually. Two hours is long
// enough for a mining trip and short enough that a line still blocked after it
// asks again rather than waiting on a request nothing is carrying.
const DEMAND_TTL_MS = 2 * 60 * 60 * 1_000;
const DEFAULT_BLOCKED_MINUTES = 10;
// One ore per corporation per pulse. A corporation whose whole mineral shelf is
// empty should not file six missions in one tick.
const DEFAULT_MAX_DEMANDS_PER_PULSE = 4;
// A demand whose mission failed (no reachable system, mission lost) waits before the same
// corporation:ore key is raised again. Without it the oldest watched shortages -- the moon and
// advanced ore reserves, which fail for want of a reachable belt -- were re-raised first on every
// pulse and filled the four-per-pulse budget for ever, so younger shortages (Omber and Kernite
// for Isogen) were never reached. The failure is recorded on the persisted demand row itself
// (`closeReason`, `failureCount`, `closedAtMs`), so it survives a restart with no extra state.
// The cap stays below DEMAND_TTL_MS: a closed row is pruned after that long, and a cooling row
// must outlive its cooldown.
const FAILURE_BACKOFF_BASE_MS = 15 * 60 * 1_000;
const FAILURE_BACKOFF_MAX_MS = 90 * 60 * 1_000;
const FAILED_CLOSE_REASONS = new Set(["failed", "mission-lost"]);
function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function demandKey(corporationID, oreTypeID) {
  return `${toPositiveInt(corporationID, 0)}:${toPositiveInt(oreTypeID, 0)}`;
}

// Preserve the completed instance before reusing an open-order lookup slot. The
// archived ID is persisted and unique even for legacy rows without a mission ID.
function preserveFinishedOrder(demands, key) {
  const previous = demands[key];
  if (previous?.status !== "closed" || previous.closeReason !== "complete") return;
  const base = `${key}:finished:${previous.missionID || previous.raisedAtMs || previous.closedAtMs || 0}`;
  let id = base, sequence = 1;
  while (demands[id]) id = `${base}:${++sequence}`;
  demands[id] = { ...previous, demandID: id };
}

function failureBackoffMs(failureCount) {
  const count = Math.max(1, toPositiveInt(failureCount, 1));
  return Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * (2 ** Math.min(count - 1, 16)));
}

function isFailedClose(demand) {
  return Boolean(demand) && String(demand.status || "") === "closed" &&
    FAILED_CLOSE_REASONS.has(String(demand.closeReason || ""));
}

// True while a failed demand's cooldown is running.
function inFailureBackoff(demand, nowMs) {
  return isFailedClose(demand) &&
    nowMs < toFiniteNumber(demand.closedAtMs, 0) + failureBackoffMs(demand.failureCount);
}

// The failure count a fresh row inherits from the failed row it replaces.
function inheritedFailureCount(existing) {
  return isFailedClose(existing) ? toPositiveInt(existing.failureCount, 0) : 0;
}

/**
 * The mineral shortfalls that have stayed blocked long enough to be worth a
 * mining trip, one entry per (producer station, mineral).
 *
 * `blockedInputsSinceMs` is stamped by `demandCoverage` the first pulse a
 * requirement is classified `blocked_inputs` and cleared the moment it is not,
 * so the age is the age of *this* blockage rather than of the demand package
 * that contains it.
 */
function listBlockedShortfalls(economyState, nowMs, options = {}) {
  const blockedForMs = Math.max(0, toFiniteNumber(options.blockedForMs, 0));
  const byKey = new Map();
  for (const { demand } of demandCoverage.listPendingDemands(economyState)) {
    for (const item of Array.isArray(demand.requirements) ? demand.requirements : []) {
      const supply = item && item.supply;
      if (!supply || String(supply.supplyStatus || "") !== "blocked_inputs") continue;
      const blockedSinceMs = toFiniteNumber(supply.blockedInputsSinceMs, 0);
      if (blockedSinceMs <= 0 || nowMs - blockedSinceMs < blockedForMs) continue;
      const stationID = toPositiveInt(supply.producerStationID, 0);
      if (stationID <= 0) continue;
      for (const input of Array.isArray(supply.inputRequirements) ? supply.inputRequirements : []) {
        const typeID = toPositiveInt(input && input.typeID, 0);
        const shortfall = Math.max(
          0,
          toPositiveInt(input.requiredQuantity, 0) -
            toPositiveInt(input.regionalAvailableQuantity, 0),
        );
        if (typeID <= 0 || shortfall <= 0) continue;
        const good = catalog.getGood(typeID);
        if (!good || (!catalog.isMineralGood(good) && good.category !== "moon_material")) continue;
        const key = `${stationID}:${typeID}`;
        const existing = byKey.get(key);
        if (existing) {
          existing.shortfall = Math.max(existing.shortfall, shortfall);
          existing.blockedSinceMs = Math.min(existing.blockedSinceMs, blockedSinceMs);
          continue;
        }
        byKey.set(key, {
          stationID,
          mineralTypeID: typeID,
          mineralTypeName: String(good.name || typeID),
          shortfall,
          blockedSinceMs,
        });
      }
    }
  }
  const byAge = (left, right) => (
    left.blockedSinceMs - right.blockedSinceMs ||
    left.stationID - right.stationID ||
    left.mineralTypeID - right.mineralTypeID
  );
  const replacement = [...byKey.values()].sort(byAge);
  // Ordinary stock production's blocked inputs (livingStockProductionInputs) wait
  // their turn behind every replacement shortfall, under the same age rule.
  const stock = new Map();
  for (const entry of Array.isArray(options.stockBlocked) ? options.stockBlocked : []) {
    const blockedSinceMs = toFiniteNumber(entry && entry.blockedSinceMs, 0);
    const stationID = toPositiveInt(entry && entry.stationID, 0);
    const typeID = toPositiveInt(entry && entry.mineralTypeID, 0);
    const shortfall = toPositiveInt(entry && entry.shortfall, 0);
    if (blockedSinceMs <= 0 || stationID <= 0 || typeID <= 0 || shortfall <= 0) continue;
    if (nowMs - blockedSinceMs < blockedForMs) continue;
    const key = `${stationID}:${typeID}`;
    if (byKey.has(key)) continue;
    const existing = stock.get(key);
    if (existing) {
      existing.shortfall = Math.max(existing.shortfall, shortfall);
      existing.blockedSinceMs = Math.min(existing.blockedSinceMs, blockedSinceMs);
    } else {
      stock.set(key, {
        stationID,
        mineralTypeID: typeID,
        mineralTypeName: String(entry.mineralTypeName || typeID),
        shortfall,
        blockedSinceMs,
      });
    }
  }
  return [...replacement, ...[...stock.values()].sort(byAge)];
}

/**
 * The cheapest ore that would cover a mineral shortfall, sized at the yield the
 * corporation would actually refine it at.
 *
 * "Cheapest" is the ISK value of the ore that has to come home, not the ore's
 * unit price: Kernite is worth thirty times Veldspar per unit and yields no
 * Tritanium at all, so pricing by the unit picks the wrong rock.
 */
function chooseOreForMineral(mineralTypeID, shortfall, efficiency, reprocessing, factionID = 0, isExcluded = null) {
  let best = null;
  const policy = require(path.join(__dirname, "../../../services/mining/lowsecResourcePolicy"));
  const { mayMineOre } = require("../../../_secondary/rareOreStockTargets");
  for (const ore of reprocessingStage.listOreGoods()) {
    // Only ore the world can actually carry. IV-Grade variants carry junk price anchors
    // (1-50 ISK) and never spawn, so the cheapest-cost rule used to pick them and
    // every Isogen/Nocxium/Zydrine request failed NO_REACHABLE_CANDIDATE_SYSTEM.
    // isSpawnableOre covers belt families only; the moon ores spawn through the moon
    // anomaly templates and are the only source of the moon_material shortfalls.
    if (!policy.isSpawnableOre(ore.typeID) && !policy.MOON_TYPE_IDS.includes(Number(ore.typeID))) continue;
    if (!mayMineOre(policy, factionID, ore.typeID)) continue;
    // A caller can strike off ore whose demand key is cooling down, so the next
    // cheapest legal ore is offered instead of the shortfall stalling behind one.
    if (isExcluded && isExcluded(ore.typeID)) continue;
    const portion = reprocessingStage.describeOrePortion(
      reprocessing,
      ore.typeID,
      efficiency,
    );
    if (!portion) continue;
    const perPortion = portion.perPortion.get(Number(mineralTypeID)) || 0;
    if (perPortion <= 0) continue;
    const portions = Math.ceil(shortfall / perPortion);
    const oreUnits = portions * portion.portionSize;
    const cost = oreUnits * toFiniteNumber(ore.priceAnchor, 0);
    if (!best || cost < best.cost || (cost === best.cost && ore.typeID < best.ore.typeID)) {
      best = { ore, oreUnits, portions, cost, perPortion };
    }
  }
  return best;
}

/**
 * Retire the demands whose window ran out.
 *
 * A demand a mission is carrying keeps its window refreshed by the mission
 * layer through `resolveDemand`, so expiry means "nobody is carrying this" —
 * either nothing ever collected it, or whoever did stopped reporting.
 */
function expireStaleDemands(economyState, nowMs) {
  let closed = 0;
  for (const demand of Object.values(economyState.miningDemands || {})) {
    if (String(demand && demand.status || "") !== "open") continue;
    if (nowMs < toFiniteNumber(demand.expiresAtMs, 0)) continue;
    demand.status = "closed";
    demand.closedAtMs = nowMs;
    demand.closeReason = "expired";
    closed += 1;
  }
  return closed;
}

/**
 * How the mission layer answers a demand: it claims one by writing its mission
 * ID onto it, keeps the window open while the mission runs, and closes it when
 * the mission closes. Nothing else may write these fields.
 */
function resolveDemand(economyState, demandID, patch = {}, nowMs = simNow()) {
  const demand = economyState &&
    economyState.miningDemands &&
    economyState.miningDemands[String(demandID || "")];
  if (!demand) return { success: false, errorMsg: "MINING_DEMAND_NOT_FOUND" };
  if (patch.missionID !== undefined) {
    const claimed = String(patch.missionID || "") || null;
    if (claimed && !demand.missionID && economyState.metrics) {
      economyState.metrics.miningDemandMissionsAccepted =
        toFiniteNumber(economyState.metrics.miningDemandMissionsAccepted, 0) + 1;
    }
    demand.missionID = claimed;
    demand.missionError = null;
  }
  if (patch.missionError !== undefined) {
    demand.missionError = String(patch.missionError || "") || null;
  }
  if (String(patch.status || "") === "closed") {
    demand.status = "closed";
    demand.closedAtMs = nowMs;
    demand.closeReason = String(patch.closeReason || "mission-closed");
    // #330: what the closing mission delivered, so the Monitor can show a finished
    // order after the bounded mission history has dropped its record.
    if (patch.deliveredUnits !== undefined) {
      demand.deliveredUnits = Math.max(toPositiveInt(demand.deliveredUnits, 0), toPositiveInt(patch.deliveredUnits, 0));
    }
    if (FAILED_CLOSE_REASONS.has(demand.closeReason)) {
      demand.failureCount = toPositiveInt(demand.failureCount, 0) + 1;
    }
  } else {
    // Any report from the carrier renews the window: a mining trip can outlast
    // the TTL, and a demand expiring under a miner who is still flying it would
    // file a second mission for the same ore.
    demand.expiresAtMs = nowMs + DEMAND_TTL_MS;
    demand.lastSeenAtMs = nowMs;
  }
  return { success: true, data: { ...demand } };
}

function listOpenDemands(economyState) {
  return Object.values(economyState && economyState.miningDemands || {})
    .filter((demand) => String(demand && demand.status || "") === "open")
    .sort((left, right) => (
      toFiniteNumber(left.raisedAtMs, 0) - toFiniteNumber(right.raisedAtMs, 0)
    ))
    .map((demand) => ({ ...demand }));
}

/**
 * One pass: close what is finished, then raise a demand for each blocked
 * mineral that has no ore already on the way.
 */
function raiseDemands(economyState, dependencies = {}, nowMs = simNow()) {
  const reprocessing = dependencies.reprocessing;
  if (!reprocessing) return { raised: 0, closed: 0 };
  if (!economyState.miningDemands || typeof economyState.miningDemands !== "object") {
    economyState.miningDemands = {};
  }
  const closed = expireStaleDemands(economyState, nowMs);
  // Minerals a reprocessing run has already promised are minerals nobody needs
  // to be sent mining for. The reprocessing stage runs immediately before this
  // one and the coverage audit that stamped the blockage ran before both, so
  // without this a shortfall relieved seconds ago still files a mining trip.
  const promised = dependencies.promisedMinerals instanceof Map
    ? dependencies.promisedMinerals
    : new Map();

  const blockedForMs = Math.max(0, toFiniteNumber(
    dependencies.blockedForMs,
    DEFAULT_BLOCKED_MINUTES * 60 * 1_000,
  ));
  const maxDemands = Math.max(1, toPositiveInt(
    dependencies.maxDemandsPerPulse,
    DEFAULT_MAX_DEMANDS_PER_PULSE,
  ));
  const shortfalls = listBlockedShortfalls(economyState, nowMs, {
    blockedForMs,
    stockBlocked: dependencies.stockBlocked,
  });
  let raised = 0;
  let unobtainable = 0;
  for (const shortfall of shortfalls) {
    try {
      if (raised >= maxDemands) break;
      const getStation = typeof dependencies.getStation === "function"
        ? dependencies.getStation
        : catalog.getStation;
      const station = getStation(shortfall.stationID);
      if (!station) continue;
      // A pirate HQ's solar-system faction may be unset or different. Factory
      // demand belongs to its employing corporation, as does its legal mining area.
      const employer = require("./factionProductionOwners").getEmployer(station.corporationID);
      const factionID = employer?.factionID || station.factionID;
      const scopePromises = dependencies.promisedMineralsForStation?.(station) || promised;
      const outstanding = shortfall.shortfall - toPositiveInt(scopePromises.get(shortfall.mineralTypeID), 0);
      if (outstanding <= 0) continue;
      const miner = dependencies.resolveMiner?.({ ...station, factionID });
      if (dependencies.resolveMiner && !miner) { unobtainable++; continue; }
      const corporationID = toPositiveInt(miner?.corporationID || station.corporationID, 0);
      const efficiency = typeof dependencies.resolveEfficiency === "function"
        ? dependencies.resolveEfficiency(station.stationID)
        : reprocessingStage.DEFAULT_STATION_YIELD;
      const choice = chooseOreForMineral(
        shortfall.mineralTypeID,
        outstanding,
        efficiency,
        reprocessing,
        factionID,
        (oreTypeID) => inFailureBackoff(
          economyState.miningDemands[demandKey(corporationID, oreTypeID)],
          nowMs,
        ),
      );
      if (!choice) {
        // Every candidate cooling down is a wait, not an unobtainable mineral.
        if (chooseOreForMineral(shortfall.mineralTypeID, outstanding, efficiency, reprocessing, factionID)) continue;
        // No ore this faction may mine and a belt can carry holds the mineral. Say so
        // rather than skipping silently; a counter, not an event, so a standing
        // blockage does not write the journal every pulse.
        unobtainable += 1;
        economyState.metrics.miningDemandsUnobtainable =
          toFiniteNumber(economyState.metrics.miningDemandsUnobtainable, 0) + 1;
        continue;
      }
      const openUnits = supplySizing.openOrderUnits(economyState.miningDemands, corporationID, choice.ore.typeID);
      const neededUnits = Math.max(0, choice.oreUnits - openUnits);
      const key = supplySizing.orderKey(economyState.miningDemands, corporationID, choice.ore.typeID,
        supplySizing.EMPIRE(factionID) && neededUnits > 0);
      const existing = economyState.miningDemands[key];
      // Ore already on the way for this corporation covers the shortfall until it
      // arrives, whether or not a mission has picked the demand up yet.
      if (existing && String(existing.status || "") === "open") {
        existing.lastSeenAtMs = nowMs;
        continue;
      }
      if (inFailureBackoff(existing, nowMs) || neededUnits <= 0) continue;
      const portion = reprocessingStage.describeOrePortion(reprocessing, choice.ore.typeID, efficiency);
      const sizedUnits = dependencies.sizingPolicy && portion
        ? supplySizing.orderUnits(dependencies.sizingPolicy, factionID, shortfall.mineralTypeID,
          choice.ore, portion, neededUnits / portion.portionSize * choice.perPortion,
          Math.max(0, outstanding - openUnits / portion.portionSize * choice.perPortion))
        : dependencies.resolveMiner ? Math.min(neededUnits, Math.max(choice.ore.portionSize || 100,
          Math.floor(6000 / Math.max(0.01, choice.ore.volume) / 100) * 100)) : neededUnits;

      const demand = {
        demandID: key,
        status: "open",
        corporationID,
        stationID: miner?.stationID || station.stationID,
        beneficiaryCorporationID: station.corporationID,
        systemID: toPositiveInt(station.systemID, 0),
        factionID: toPositiveInt(factionID, 0),
        resourceFamily: "ore",
        oreTypeID: choice.ore.typeID,
        oreTypeName: String(choice.ore.name || choice.ore.typeID),
        mineralTypeID: shortfall.mineralTypeID,
        mineralTypeName: shortfall.mineralTypeName,
        mineralShortfall: outstanding,
        requestedUnits: sizedUnits,
        factoryShortfall: outstanding,
        refineryEfficiency: efficiency,
        reason: MISSION_REASON,
        blockedSinceMs: shortfall.blockedSinceMs,
        raisedAtMs: nowMs,
        lastSeenAtMs: nowMs,
        expiresAtMs: nowMs + DEMAND_TTL_MS,
        missionID: null,
        missionError: null,
        closedAtMs: 0,
        closeReason: null,
        failureCount: inheritedFailureCount(existing),
      };
      preserveFinishedOrder(economyState.miningDemands, key);
      economyState.miningDemands[key] = demand;
      economyState.metrics.miningDemandsRaised =
        toFiniteNumber(economyState.metrics.miningDemandsRaised, 0) + 1;
      raised += 1;
      if (typeof dependencies.addEvent === "function") {
        dependencies.addEvent("mining_demand_raised", null, {
          demandID: demand.demandID,
          corporationID,
          stationID: demand.stationID,
          oreTypeID: demand.oreTypeID,
          requestedUnits: demand.requestedUnits,
          mineralTypeID: demand.mineralTypeID,
          mineralShortfall: demand.mineralShortfall,
          blockedForMs: nowMs - demand.blockedSinceMs,
        }, nowMs);
      }

    } catch (error) {
      failItem(economyState, "miningDemand", shortfall, error, nowMs, dependencies.reportFailure);
    }
  }
  return unobtainable > 0 ? { raised, closed, unobtainable } : { raised, closed };
}

/**
 * The other direction of the same pull: a corporation whose ore shelves have
 * been thin for a while asks its own miners to restock them.
 *
 * `raiseDemands` above answers one blocked production line. This answers the
 * standing shortage that precedes one — `livingEconomyProcurement` already
 * computes an ore shortage per station and already subtracts the ore our miners
 * have landed but not yet had credited, so a shortage that survives both is a
 * corporation genuinely short of rock.
 *
 * **Why it waits.** A shortage that appeared this pulse is a market buy: the
 * procurement review answers in seconds and a mining trip answers in tens of
 * minutes. Only a shortage that has *stayed* is worth a miner, which is the
 * same policy the blocked-line half runs and the same setting
 * (`livingEconomyMiningDemandBlockedMinutes`) — a standing shortage, not an
 * instantaneous one. The watch below is what gives a procurement shortage an
 * age at all; a blocked requirement already carried one.
 *
 * **It never takes the key from a blocked line.** Both halves share one row
 * space, keyed corporation:ore, and a corporation is permanently a little short
 * of Veldspar — so a stock demand holding that key would lock out the blocked
 * line that needs it. It runs after the blocked half in the same pulse, and an
 * open demand for that key stops it dead.
 */
function raiseStockDemands(economyState, dependencies = {}, nowMs = simNow()) {
  if (!economyState.miningDemands || typeof economyState.miningDemands !== "object") {
    economyState.miningDemands = {};
  }
  economyState.miningDemandWatch = watchState.normalizeWatch(
    economyState.miningDemandWatch,
  );
  const watch = economyState.miningDemandWatch;
  const shortages = Array.isArray(dependencies.shortages) ? dependencies.shortages : [];
  const shortForMs = Math.max(0, toFiniteNumber(
    dependencies.shortForMs,
    DEFAULT_BLOCKED_MINUTES * 60 * 1_000,
  ));
  const maxDemands = Math.max(1, toPositiveInt(
    dependencies.maxDemandsPerPulse,
    DEFAULT_MAX_DEMANDS_PER_PULSE,
  ));

  // `shortages` may be a partial view of the world. The procurement half is a
  // rotating regional scan while the lowsec reserve half is global and runs on
  // every pulse. Keep the observations separate so an unseen region is not
  // mistaken for a cleared shortage.
  const seenByScope = new Map();
  const scopeForShortage = (shortage) => watchState.normalizeScanScope(
    shortage.scanScope || shortage.scope || dependencies.scanScope,
    watchState.GLOBAL_SCAN_SCOPE,
  );
  for (const shortage of shortages) {
    const key = demandKey(shortage.corporationID, shortage.oreTypeID);
    const scope = scopeForShortage(shortage);
    if (!seenByScope.has(scope)) seenByScope.set(scope, new Set());
    seenByScope.get(scope).add(key);
    watch[key] = watchState.recordObservation(
      watch[key],
      scope,
      shortage.shortage,
      nowMs,
    );
  }

  const explicitScopes = Array.isArray(dependencies.evaluatedScopes)
    ? dependencies.evaluatedScopes
    : Array.isArray(dependencies.scannedScopes)
      ? dependencies.scannedScopes
      : null;
  const evaluatedScopes = explicitScopes === null
    ? [...seenByScope.keys()]
    : [...new Set(explicitScopes
      .map((scope) => watchState.normalizeScanScope(scope))
      .filter(Boolean))];
  if (explicitScopes === null && evaluatedScopes.length <= 0) {
    evaluatedScopes.push(watchState.GLOBAL_SCAN_SCOPE);
  }

  // A legacy watch has no provenance. Direct callers that predate scope
  // metadata retain the old global cleanup semantics; the stage passes an
  // explicit scope list, so persisted legacy watches are not erased merely by
  // an unrelated regional pulse. A later matching observation transfers the
  // legacy clock to its real scope.
  const cleanupScopes = explicitScopes === null
    ? [...new Set([...evaluatedScopes, watchState.LEGACY_SCAN_SCOPE])]
    : evaluatedScopes;
  for (const key of Object.keys(watch)) {
    let entry = watchState.normalizeEntry(watch[key]);
    if (!entry) {
      delete watch[key];
      continue;
    }
    for (const scope of cleanupScopes) {
      if (seenByScope.get(scope)?.has(key)) continue;
      entry = watchState.removeObservation(entry, scope);
      if (!entry) break;
    }
    if (entry) watch[key] = entry;
    else delete watch[key];
  }

  let raised = 0;
  const watchSinceForShortage = (shortage) => {
    const entry = watch[demandKey(shortage.corporationID, shortage.oreTypeID)];
    const observation = entry && entry.observations &&
      entry.observations[scopeForShortage(shortage)];
    return Math.min(toFiniteNumber(observation && observation.shortSinceMs, nowMs),
      shortage.factoryShortfall > 0 ? toFiniteNumber(shortage.blockedSinceMs, nowMs) : nowMs);
  };
  const ordered = [...shortages].sort((left, right) => (
    Number((right.factoryShortfall || 0) > 0) - Number((left.factoryShortfall || 0) > 0) ||
    watchSinceForShortage(left) - watchSinceForShortage(right) ||
    right.shortage - left.shortage
  ));
  const eligible = [];
  for (const shortage of ordered) {
    const corporationID = toPositiveInt(shortage.corporationID, 0);
    const oreTypeID = toPositiveInt(shortage.oreTypeID, 0);
    let requestedUnits = toPositiveInt(shortage.shortage, 0);
    if (corporationID <= 0 || oreTypeID <= 0 || requestedUnits <= 0) continue;
    const watchKey = demandKey(corporationID, oreTypeID);
    const key = supplySizing.orderKey(economyState.miningDemands, corporationID, oreTypeID,
      shortage.factoryShortfall > 0 && supplySizing.EMPIRE(shortage.factionID));
    if (key !== watchKey && shortage.factoryOreUnits > 0) {
      requestedUnits = Math.min(requestedUnits, Math.max(0, shortage.factoryOreUnits -
        supplySizing.openOrderUnits(economyState.miningDemands, corporationID, oreTypeID)));
    }
    if (requestedUnits <= 0) continue;
    const entry = watch[watchKey];
    const observation = entry && entry.observations &&
      entry.observations[scopeForShortage(shortage)];
    if (
      !observation ||
      nowMs - watchSinceForShortage(shortage) < shortForMs
    ) continue;
    const existing = economyState.miningDemands[key];
    if (existing && String(existing.status || "") === "open") {
      existing.lastSeenAtMs = nowMs;
      continue;
    }
    // A failed key cools down without spending a slot, so the next shortage gets it.
    if (inFailureBackoff(existing, nowMs)) continue;
    eligible.push({ shortage, corporationID, oreTypeID, requestedUnits, observation, key });
  }

  // Equipment inputs precede shelf filling. Among shelves, a region's many
  // million-unit ore gaps must leave room for its mature ice gap: give each
  // resource family one place, then retain age/size order. Only this pulse's
  // global reserve and regional shard shortages are considered.
  const factoryInputs = [];
  const firstByFamily = [];
  const remaining = [];
  const seenFamilies = new Set();
  for (const candidate of eligible) {
    try {
      if ((candidate.shortage.factoryShortfall || 0) > 0) {
        factoryInputs.push(candidate);
        continue;
      }
      const family = String(
        candidate.shortage.resourceFamily ||
        catalog.miningResourceFamily(catalog.getGood(candidate.oreTypeID)) ||
        "ore",
      );
      if (seenFamilies.has(family)) remaining.push(candidate);
      else {
        seenFamilies.add(family);
        firstByFamily.push(candidate);
      }

    } catch (error) {
      failItem(economyState, "miningStockDemand", candidate, error, nowMs, dependencies.reportFailure);
    }
  }
  for (const { shortage, corporationID, oreTypeID, requestedUnits, observation, key } of
    [...factoryInputs, ...firstByFamily, ...remaining]) {
    if (raised >= maxDemands) break;
    const existing = economyState.miningDemands[key];
    if (existing && String(existing.status || "") === "open") {
      existing.lastSeenAtMs = nowMs;
      continue;
    }

    const demand = {
      demandID: key,
      status: "open",
      corporationID,
      stationID: toPositiveInt(shortage.stationID, 0),
      systemID: toPositiveInt(shortage.systemID, 0),
      factionID: toPositiveInt(shortage.factionID, 0),
      resourceFamily: String(
        shortage.resourceFamily ||
        catalog.miningResourceFamily(catalog.getGood(oreTypeID)) ||
        "ore",
      ),
      oreTypeID,
      oreTypeName: String(shortage.oreTypeName || oreTypeID),
      // A stock demand is not tracing a mineral back to a rock; it wants the
      // rock itself, which is why these two are empty rather than guessed at.
      mineralTypeID: shortage.mineralTypeID || 0,
      mineralTypeName: shortage.mineralTypeName || null,
      mineralShortfall: shortage.mineralShortfall || 0,
      factoryShortfall: shortage.factoryShortfall || 0,
      requiredIceSupply: shortage.resourceFamily === "ice" && shortage.requiredIceSupply === true,
      beneficiaryCorporationID: shortage.beneficiaryCorporationID,
      requestedUnits,
      refineryEfficiency: 0,
      reason: STOCK_REASON,
      blockedSinceMs: watchSinceForShortage(shortage),
      raisedAtMs: nowMs,
      lastSeenAtMs: nowMs,
      expiresAtMs: nowMs + DEMAND_TTL_MS,
      missionID: null,
      missionError: null,
      closedAtMs: 0,
      closeReason: null,
      failureCount: inheritedFailureCount(existing),
    };
    preserveFinishedOrder(economyState.miningDemands, key);
    economyState.miningDemands[key] = demand;
    economyState.metrics.miningDemandsRaised =
      toFiniteNumber(economyState.metrics.miningDemandsRaised, 0) + 1;
    economyState.metrics.miningStockDemandsRaised =
      toFiniteNumber(economyState.metrics.miningStockDemandsRaised, 0) + 1;
    raised += 1;
    if (typeof dependencies.addEvent === "function") {
      dependencies.addEvent("mining_demand_raised", null, {
        demandID: demand.demandID,
        corporationID,
        stationID: demand.stationID,
        oreTypeID,
        requestedUnits,
        reason: STOCK_REASON,
        shortForMs: nowMs - demand.blockedSinceMs,
      }, nowMs);
    }
  }
  return { raised, watched: Object.keys(watch).length };
}

// #330: a completed order stays in the table for LU Monitor's finished-order list
// (livingFactionIndustryRequests FINISHED_ROW_MS). Failed, lost and expired rows keep the
// 2 h prune, which the failure backoff above relies on. The raise path replaces any non-open
// row under its lookup key, preserving completed instances under unique history IDs.
const COMPLETE_DEMAND_KEEP_MS = 24 * 60 * 60 * 1_000;
function isPrunable(demand, nowMs) {
  const keepMs = String(demand && demand.closeReason || "") === "complete" ? COMPLETE_DEMAND_KEEP_MS : DEMAND_TTL_MS;
  return String(demand && demand.status || "") === "closed" &&
    toFiniteNumber(demand && demand.closedAtMs, nowMs) < nowMs - keepMs;
}

function getStatus(economyState) {
  const demands = Object.values(economyState && economyState.miningDemands || {});
  const open = demands.filter((demand) => String(demand.status || "") === "open");
  return {
    total: demands.length,
    open: open.length,
    withMission: open.filter((demand) => Boolean(demand.missionID)).length,
    openUnits: open.reduce((sum, demand) => sum + toPositiveInt(demand.requestedUnits, 0), 0),
  };
}

module.exports = {
  DEFAULT_BLOCKED_MINUTES,
  DEFAULT_MAX_DEMANDS_PER_PULSE,
  DEMAND_TTL_MS,
  COMPLETE_DEMAND_KEEP_MS,
  FAILURE_BACKOFF_BASE_MS,
  FAILURE_BACKOFF_MAX_MS,
  MISSION_REASON,
  STOCK_REASON,
  chooseOreForMineral,
  demandKey,
  expireStaleDemands,
  failureBackoffMs,
  inFailureBackoff,
  getStatus,
  isPrunable,
  listBlockedShortfalls,
  listOpenDemands,
  raiseDemands,
  raiseStockDemands,
  resolveDemand,
};
