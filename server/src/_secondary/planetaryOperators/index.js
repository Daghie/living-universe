"use strict";

const { resolveConfig } = require("./config");
const { designateOperators } = require("./operators");
const { selectPlanets, assignLanes, planetRank } = require("./selection");
const { recipeNeeds } = require("./reserves");
const { laneCapUnits } = require("./accrual");
const { laneKey } = require("./holdings");
const { createDueLanes } = require("./dueLanes");

// Fields whose change makes a re-plan write the lane.
const LANE_FIELDS = ["planetTypeID", "systemID", "berthStationID", "outsideTerritory", "typeID", "operatorKey", "capUnits"];

// #260 planetary operators: the service one economy pulse stage drives.
//
// Each pass does two bounded things. It re-plans ONE faction (round robin):
// which courier slots are its PI operators (P3), which planets they work,
// inside or near its territory (P6), and which product each planet lane makes
// (P1, P4) up to recipe need plus a burst buffer (P5). Then it accrues at most
// `maxLanesPerPass` due lanes through the faction stock owner (P7). Goods stay
// on the planet until a real hauler collects them (P2, freight.js).
//
// Dependencies are explicit; runtime.js supplies the default world:
//   catalog          buildCatalog() result
//   holdings()       the owner's planetary API (livingFactionResources.planetary)
//   factions()       faction IDs that may run operators
//   candidates(factionID, livingState) -> { planets, hubStationID, blocker }
//   staffing(flight, livingState, nowMs) -> null | blocker code
//   now()
function createPlanetaryOperators(d) {
  const config = resolveConfig(d.config);
  const catalog = d.catalog;
  const now = d.now || Date.now;
  const reportFailure = d.reportFailure || (() => {});
  // b31 P3c caller #2 / port F2c'': lane accruals AND lane upserts stage their stock fence (no boundedStage = the plain call).
  const stage = typeof d.boundedStage === "function" ? d.boundedStage : run => run();
  // In-memory, rebuilt from the owner's rows on the first pass: lane due
  // times, each faction's latest plan, and the round-robin cursor. Nothing
  // here is authoritative; losing it costs one re-plan per faction.
  const due = createDueLanes();
  const plans = new Map();
  const work = { passes: 0, lanesVisited: 0, produced: 0, offlineCredits: 0, plansBuilt: 0, failures: 0, planRetries: 0 };
  let bootAtMs = null, cursor = 0, lastPassAtMs = 0;
  let ownerKey = null, unsubscribe = null;

  function dueAt(lane) {
    return Math.max(Number(lane.accruedThroughMs) || 0, Number(lane.lastAccrualAtMs) || 0) + config.laneAccrualIntervalMs;
  }
  function index(lane) {
    if (!lane) return;
    // A lane that has not been accrued since boot owes offline credit now.
    const at = Number(lane.accruedThroughMs) < bootAtMs ? 0 : dueAt(lane);
    due.set({ laneID: lane.laneID, factionID: Number(lane.factionID), operatorKey: lane.operatorKey, dueAtMs: at });
  }
  function boot(nowMs) {
    const holdings = d.holdings();
    const nextOwner = holdings.ownerKey || d.holdings;
    if (ownerKey !== nextOwner) {
      unsubscribe?.(); unsubscribe = null;
      ownerKey = nextOwner; bootAtMs = null; cursor = 0;
      due.clear(); plans.clear();
    }
    if (bootAtMs !== null) return;
    // Publish the boot clock only after a complete read. A refused/partial
    // read must be retried on the next pulse rather than leave an empty queue.
    const lanes = holdings.listLanes();
    bootAtMs = nowMs;
    for (const lane of lanes) index(lane);
    unsubscribe = holdings.subscribeLanes?.((laneID, lane) => lane ? index(lane) : due.remove(laneID));
  }

  function needsFor(factionID, requirements) {
    const owners = d.employer || (() => null);
    const live = (requirements || []).filter(row => Number(owners(row.corporationID)?.factionID) === Number(factionID));
    return recipeNeeds(catalog, { liveRequests: live, runsCovered: config.reserveRuns, ...(d.directInputs ? { directInputs: d.directInputs } : {}) });
  }

  // Re-plan one faction. Lanes are upserted (stock kept, clocks kept) and any
  // lane the plan no longer uses is retired; a retired lane keeps its goods
  // until a hauler empties it.
  function planFaction(factionID, livingState, requirements, nowMs, flights = Object.values(livingState?.flights || {})) {
    const holdings = d.holdings();
    // Retired history cannot affect saved operators, planet preference or
    // retirement. A picked old lane is read by its ID inside upsertLane.
    const listed = holdings.listActiveLanes ? holdings.listActiveLanes(factionID) : holdings.listLanes(factionID);
    const own = holdings.ownerKey ? listed : listed.filter(lane => Number(lane.factionID) === Number(factionID));
    const ownByID = new Map(own.map(lane => [lane.laneID, lane]));
    const saved = [...new Set(own.filter(lane => !lane.retired).map(lane => lane.operatorKey))];
    const operators = designateOperators(flights, factionID, config.operatorsPerFaction, saved).map(slot => {
      const flight = livingState.flights?.[slot.flightID];
      const blocker = d.staffing(flight, livingState, nowMs);
      return { ...slot, staffed: !blocker, blocker };
    });
    const plan = { factionID: Number(factionID), plannedAtMs: nowMs, operators, requested: config.operatorsPerFaction,
      shortfall: Math.max(0, config.operatorsPerFaction - operators.length), planets: [], lanes: [], blocked: [],
      missingNames: [], idleLanes: 0, blocker: null, retired: 0, hubStationID: null };
    if (!operators.length) plan.blocker = "PI_OPERATOR_TRAVEL_SLOTS_EXHAUSTED";
    const needs = needsFor(factionID, requirements);
    const area = operators.length ? d.candidates(factionID, livingState) : { planets: [] };
    plan.hubStationID = area.hubStationID || null;
    if (!plan.blocker && area.blocker) plan.blocker = area.blocker;
    const existing = [...new Set(own.filter(lane => !lane.retired).map(lane => lane.planetID))];
    const picked = selectPlanets({ catalog, candidates: area.planets || [], needs,
      maxPlanets: operators.length * config.planetsPerOperator, lanesPerPlanet: config.lanesPerPlanet, existing });
    // Lanes and operators follow a canonical planet order, so the same set of
    // planets always yields the same assignment (and so no write on re-plan).
    picked.planets.sort((a, b) => planetRank(a) - planetRank(b) ||
      (a.jumps || 0) - (b.jumps || 0) || Number(a.planetID) - Number(b.planetID));
    const assigned = assignLanes({ catalog, planets: picked.planets, needs, lanesPerPlanet: config.lanesPerPlanet });
    plan.missingNames = picked.missingNames;
    plan.blocked = assigned.blocked;
    plan.idleLanes = assigned.idleLanes;
    if (!plan.blocker && !assigned.lanes.length && operators.length) plan.blocker = picked.planets.length ? "PI_NO_PRODUCT_NEEDED" : "PI_NO_ELIGIBLE_PLANET";
    // Planets are dealt round robin, so every operator works and none holds
    // more than `planetsPerOperator` (the plan never picks more than that many
    // per operator).
    const operatorOf = new Map(picked.planets.map((planet, i) => [Number(planet.planetID), operators[i % operators.length]]));
    const lanesPerProduct = new Map();
    for (const row of assigned.lanes) lanesPerProduct.set(row.typeID, (lanesPerProduct.get(row.typeID) || 0) + 1);
    const keep = new Set();
    for (const row of assigned.lanes) {
      const operator = operatorOf.get(Number(row.planet.planetID));
      const product = catalog.product(row.typeID);
      const capUnits = laneCapUnits({ recipeNeed: Math.ceil((needs.get(row.typeID) || 0) / lanesPerProduct.get(row.typeID)),
        burstFraction: config.burstFraction, volume: product.volume, storageM3: config.laneStorageM3 });
      const spec = { factionID, planetID: row.planet.planetID, lane: row.lane, planetTypeID: row.planet.typeID,
        systemID: row.planet.systemID, berthStationID: row.planet.berthStationID, outsideTerritory: Boolean(row.planet.outsideTerritory),
        typeID: row.typeID, operatorKey: operator.operatorKey, staffed: operator.staffed, capUnits };
      const laneID = laneKey(factionID, row.planet.planetID, row.lane);
      const old = ownByID.get(laneID);
      // An unchanged lane costs no transaction: a stable world re-plans for free.
      if (!old || old.retired || old.pendingTypeID || LANE_FIELDS.some(key => String(old[key]) !== String(spec[key]))) {
        // F2c'': staged like the accrual (same 'stock.planetary' stage). The upsert is value-idempotent (an existing lane is rewritten with
        // the same fields, no epoch/receipt twice), so a refused-at-start or lost staged upsert is simply planned again next cycle.
        stage(() => holdings.upsertLane(spec, nowMs));
        index(holdings.getLane(laneID));
      } else if (!due.has(laneID)) index(old);
      keep.add(laneID);
      plan.lanes.push({ laneID, planetID: Number(row.planet.planetID), lane: row.lane, typeID: row.typeID, name: product.name,
        capUnits, operatorKey: operator.operatorKey });
    }
    for (const planet of picked.planets) {
      plan.planets.push({ planetID: Number(planet.planetID), typeID: Number(planet.typeID),
        typeName: catalog.planetType(planet.typeID)?.name || null, systemID: Number(planet.systemID),
        berthStationID: Number(planet.berthStationID), outsideTerritory: Boolean(planet.outsideTerritory),
        corridor: Boolean(planet.corridor), jumps: Number(planet.jumps) || 0, operatorKey: operatorOf.get(Number(planet.planetID))?.operatorKey || null });
    }
    for (const lane of own) {
      if (keep.has(lane.laneID) || lane.retired) continue;
      const result = holdings.retireLane(lane.laneID, nowMs);
      plan.retired++;
      if (result.removed) due.remove(lane.laneID);
      else index(holdings.getLane(lane.laneID));
    }
    plans.set(Number(factionID), plan);
    work.plansBuilt++;
    return plan;
  }

  // Staffing for the interval that starts now. Unknown until the faction's
  // first plan since boot: the lane keeps what it was left with, so an offline
  // gap is credited as the world stood when it stopped.
  function staffedNow(entry, lane, livingState, nowMs) {
    const plan = plans.get(entry.factionID);
    if (!plan) return Boolean(lane?.staffed);
    const operator = plan.operators.find(row => row.operatorKey === entry.operatorKey);
    if (!operator) return false;
    return !d.staffing(livingState?.flights?.[operator.flightID], livingState, nowMs);
  }

  function accrueDue(livingState, nowMs) {
    const holdings = d.holdings();
    const chosen = due.takeDue(nowMs, config.maxLanesPerPass);
    const result = { visited: 0, produced: 0, offline: 0, receipts: [] };
    for (const entry of chosen) {
      try {
        const lane = holdings.getLane(entry.laneID);
        if (!lane) continue;
        result.visited++;
        // b31 P3c caller #2 (R19 order): the lane's accrual stages its stock fence instead of waiting for the save. A refusal at
        // start (D-1) is pending-typed and lands in the F10 branch below: retried in a second, no failure. No boundedStage
        // (a bare service in tests, bounded custody off) = the plain call, as before.
        const outcome = stage(() => holdings.accrue(entry.laneID, nowMs, {
          unitsPerHour: config.laneUnitsPerHour, maxWindowMs: config.maxAccrualWindowMs, bootAtMs,
          p0Cost: row => catalog.product(row.typeID)?.p0Cost || 0,
          staffed: staffedNow(entry, lane, livingState, nowMs) }));
        if (!outcome.success) { due.remove(entry.laneID); continue; }
        result.produced += outcome.produced || 0;
        if (outcome.offline) result.offline++;
        if (outcome.receipt) result.receipts.push(outcome.receipt.receiptID);
        index(holdings.getLane(entry.laneID));
      } catch (error) {
        // b31 P3b F10 (R19): a pending fence is not a lane failure: no failure count, no report, retry in a second.
        if (require("../persistencePending").isPending(error)) {
          entry.dueAtMs = nowMs + 1000;
          due.set(entry);
          continue;
        }
        work.failures++;
        reportFailure("planetaryOperators", entry.laneID, error);
        // Back off one interval rather than retrying a failing lane every pass.
        entry.dueAtMs = nowMs + config.laneAccrualIntervalMs;
        due.set(entry);
      }
    }
    return result;
  }

  // One pulse. `requirements` are the economy's live request rows; only
  // production inputs raise a need.
  function pass({ livingState, nowMs = now(), requirements = [] } = {}) {
    boot(nowMs);
    work.passes++;
    lastPassAtMs = nowMs;
    const factions = d.factions();
    let planned = null;
    // The population owner supplies live operator membership. Standalone
    // callers without that owner build one view for this synchronous pulse.
    const view = factions.length ? d.flightView?.(livingState) : null;
    const flights = !view && factions.length ? Object.values(livingState?.flights || {}) : [];
    // A population that has not loaded is not evidence that operators are gone.
    if (factions.length && (view ? view.loaded : flights.length)) {
      const factionID = factions[cursor % factions.length];
      cursor = (cursor + 1) % factions.length;
      try { planned = planFaction(factionID, livingState, requirements, nowMs,
        view ? view.forFaction(factionID) : flights); } catch (error) {
        // F2c'': a pending/refused lane fence is not a planning failure: no failure count, no report. The cursor goes back so this
        // faction is planned again on the next pass (lanes already written are unchanged, so the retry costs only what is left).
        if (require("../persistencePending").isPending(error)) {
          cursor = (cursor + factions.length - 1) % factions.length;
          work.planRetries++;
        } else {
          work.failures++;
          reportFailure("planetaryOperators", `faction:${factionID}`, error);
        }
      }
    }
    const accrued = accrueDue(livingState, nowMs);
    work.lanesVisited += accrued.visited;
    work.produced += accrued.produced;
    work.offlineCredits += accrued.offline;
    return { success: true, plannedFactionID: planned?.factionID || null, ...accrued,
      dueBacklog: due.countDue(nowMs) };
  }

  // The Monitor's read: copies, never live plan objects.
  function report(factionID) {
    const plan = plans.get(Number(factionID));
    return { bootAtMs, lastPassAtMs, work: { ...work, deadlineComparisons: due.comparisons }, laneCount: due.size, config: { ...config },
      plan: plan ? JSON.parse(JSON.stringify(plan)) : null };
  }

  return { pass, planFaction, report, config };
}

module.exports = { createPlanetaryOperators };
