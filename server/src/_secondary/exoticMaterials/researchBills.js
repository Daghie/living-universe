"use strict";

// The invention bills a faction's research factories may actually start (#275).
//
// Owner, 18 Oct 2026: "identify all invention materials required by every
// invention job that will produce BPCs, and make sure that these are generated
// for each faction in their stock, they should not get datacores that they
// cannot use". Before this, the datacore lane weighted cores by how many pilots
// fly each hull, while the collection planner applied the factory's shelf and
// premium-spare gates: most cores served exhumer bills no factory was allowed
// to start, and the module bills' fields were almost never made.
//
// One definition of an eligible bill, read by both the Manufacturer collection
// planner (which attempt a trip fetches) and the datacore lane (which cores it
// generates), so the two cannot disagree again. Built with explicit
// dependencies:
//   goods                      registered faction goods (advanced recipes only)
//   industry                   createBlueprintLookup, planInvention
//   schedulable(row, group)    may this worker row take a job of that group
//   factionOf(corporationID)   faction of a corporation, or 0
//   producerCeiling(station, good)  the workplace's shelf ceiling (0: cannot make)
//   activeJobs(state)          the active industry jobs
//   sourceDesign(state, corporationID, recipe)  may the faction copy the T1
//                              original this attempt spends a run of (lane only)
//
// review() builds one disposable view per call: the source bases, schedulable
// science workers, pending replacement products and one blueprint lookup. The
// gates of each workplace are evaluated lazily, once per view, in the
// planner's order: pending replacements first, then the faction's pilot basket,
// which is cached per usage revision. Nothing is written and no stock history
// is read; every stock question is a station-local ledger point read.

// b22 C3 3b: bill planning counts stock minus the unlisted datacore sale pile (billAvailable), never the pile.
const salePile = require("./datacoreSalePile");

const COPY_LIMIT = 3;

function createResearchBills(d) {
  const advanced = d.goods.filter(good => good.factionRecipe?.kind === "advanced");
  let usageKey = null, baskets = new Map();
  const work = { reviews: 0, workplaceGates: 0, goodsChecked: 0 };

  function review({ state, usage, ledger }) {
    if (!state || usage?.state !== "available" || !ledger.factionAccess.active()) return null;
    work.reviews += 1;
    const key = `${usage.state}:${usage.revision}`;
    if (key !== usageKey) { baskets = new Map(); usageKey = key; }
    const sources = new Map();
    const bases = ledger.factionAccess.productionStations().slice().sort((a, b) =>
      Number(b.kind === "headquarters") - Number(a.kind === "headquarters") || Number(a.stationID) - Number(b.stationID));
    for (const base of bases) if (!sources.has(Number(base.factionID))) {
      // Accrual keeps its receipted source even when a lower-ID headquarters
      // is added later. Read that small lane row, not the whole stock ledger.
      const lane = ledger.factionResources.readExoticSource?.(`${Number(base.factionID)}:datacore`);
      const kept = Number(lane?.stationID) > 0 && bases.find(row =>
        Number(row.factionID) === Number(base.factionID) && Number(row.stationID) === Number(lane.stationID));
      sources.set(Number(base.factionID), kept || base);
    }
    const lookup = d.industry.createBlueprintLookup(state.industryBlueprints);
    const replacementProducts = new Set();
    for (const demand of Object.values(state.replacementDemands || {})) {
      if (demand.status !== "pending") continue;
      for (const item of demand.requirements || []) if (Number(item.quantity) >
          (Number(demand.fulfilledQuantities?.[item.typeID]) || 0)) {
        replacementProducts.add(`${d.factionOf(demand.corporationID)}:${Number(item.typeID)}`);
      }
    }
    let activeJobs = null;
    const jobs = () => activeJobs ||= d.activeJobs?.(state) || [];
    const workplaces = new Map(bases.map(base => [`${Number(base.factionID)}:${Number(base.stationID)}`, base]));
    const workers = Object.values(state.industryPilots || {}).filter(worker => d.schedulable(worker, "science"));
    const staffedSources = new Set(workers.filter(worker =>
      Number(sources.get(d.factionOf(worker.corporationID))?.stationID) === Number(worker.stationID))
      .map(worker => d.factionOf(worker.corporationID)));
    // Requests change without a pilot usage revision. Keep only the shelf
    // basket cached; derive request priority once per faction in this review.
    const reviewBaskets = new Map(), atWorkplace = new Map();
    function basket(factionID) {
      if (!baskets.has(factionID)) baskets.set(factionID, advanced.filter(good => usage.has(factionID, good.typeID)));
      if (!reviewBaskets.has(factionID)) {
        const requested = advanced.filter(good => replacementProducts.has(`${factionID}:${good.typeID}`));
        reviewBaskets.set(factionID, [...requested, ...baskets.get(factionID)
          .filter(good => !replacementProducts.has(`${factionID}:${good.typeID}`))]);
      }
      return reviewBaskets.get(factionID);
    }

    // Every attempt the factory at this workplace may start once its datacores
    // are there: a workplace that can make it, at most three usable copies,
    // and a supported datacore-only invention recipe. `worker` supplies the skills
    // the plan is drawn up for; the gates do not depend on who it is.
    function billsAt(worker) {
      const factionID = d.factionOf(worker.corporationID);
      const workplaceKey = `${Number(worker.corporationID)}:${Number(worker.stationID)}`;
      if (atWorkplace.has(workplaceKey)) return atWorkplace.get(workplaceKey);
      work.workplaceGates += 1;
      const result = [];
      for (const good of basket(factionID)) {
        work.goodsChecked += 1;
        const candidate = { good, recipe: { finiteRuns: true },
          demandDriven: replacementProducts.has(`${factionID}:${good.typeID}`),
          station: { ...workplaces.get(`${factionID}:${Number(worker.stationID)}`), stationID: worker.stationID,
            corporationID: worker.corporationID, systemID: worker.systemID, pilotProductionUsage: usage } };
        if (d.producerCeiling) {
          const ceiling = d.producerCeiling(candidate.station, good);
          if (!(ceiling > 0)) continue;
        }
        // Owner, 23 Oct 2026: full finished stock and premium spare hulls
        // stop building, never invention ahead of need.
        const usableCopies = lookup.factionCopies(worker.corporationID, good.typeID)
          .filter(copy => Number(copy.runsRemaining) > 0).length;
        if (usableCopies >= COPY_LIMIT) continue;
        // Planned against the source stock, as a collection trip loads it. A
        // plan short only of datacores is still a usable bill for the lane.
        const source = sources.get(factionID);
        const plan = d.industry.planInvention({ candidate, pilot: worker, billStock: true,
          // A grounded/replacement bill's own fields are not held back by the sale pile.
          available: typeID => source ? salePile.billAvailable(ledger.factionResources, factionID, typeID,
            source.stationID, candidate.demandDriven === true) : 0 });
        if (!(plan.ok || plan.reason === "WAITING_FOR_DATACORES") || !plan.recipe?.datacores?.length) continue;
        result.push(Object.freeze({ factionID, productTypeID: Number(good.typeID), good, recipe: plan.recipe,
          corporationID: Number(worker.corporationID), stationID: Number(worker.stationID),
          demandDriven: candidate.demandDriven, usableCopies, sourceComplete: plan.ok === true,
          datacores: Object.freeze(plan.recipe.datacores.map(core => Object.freeze({
            typeID: Number(core.typeID), quantity: Number(core.quantity) }))) }));
      }
      atWorkplace.set(workplaceKey, result);
      return result;
    }

    let pending = null;
    // The lane's extra question: may this attempt start at all? One running
    // attempt per faction product already holds its spent cores, and a T2
    // attempt needs an idle T1 copy or the right to copy the T1 original.
    function startable(bill) {
      if (!pending) {
        pending = new Set();
        for (const job of jobs()) {
          if (job?.activity === "invention" && ["queued", "reserving", "running"].includes(job.status)) {
            pending.add(`${d.factionOf(job.corporationID)}:${Number(job.productTypeID)}`);
          }
        }
      }
      if (pending.has(`${bill.factionID}:${bill.productTypeID}`)) return false;
      if (bill.recipe?.requiresSourceCopy !== true) return true;
      if (lookup.pickSourceCopy?.(bill.corporationID, bill.recipe.sourceBlueprintTypeID)) return true;
      return Boolean(d.sourceDesign?.(state, bill.corporationID, bill.recipe));
    }

    return {
      workers,
      source: factionID => sources.get(Number(factionID)) || null,
      staffed: factionID => staffedSources.has(Number(factionID)),
      billsAt,
      startable,
    };
  }

  return { review, getWorkCounts: () => ({ ...work }) };
}

const coversBill = (pool, bill) => Boolean(pool) && bill.datacores.every(core => (pool.get(core.typeID) || 0) >= core.quantity);
function spend(pool, bill) {
  for (const core of bill.datacores) pool.set(core.typeID, Math.max(0, (pool.get(core.typeID) || 0) - core.quantity));
}

// The cores one faction's lane should generate next (pure; no I/O).
//   source     Map typeID -> unspent cores at the lane's source station
//   at         Map stationID -> Map typeID -> cores at that workplace plus
//              receipted collection cargo travelling to it
//   reserved   bills already served first (grounded pilots); they only use
//              up stock here and receive no units from this function
//   bills      the ordinary eligible bills, in supply order, each
//              { datacores, stations: [workplace IDs], copies }
// A bill is covered when one workplace it may run at or the source holds all of
// it: a collection trip fetches only a complete source bill, so partial stock
// at a workplace is never counted towards a new one. Covered stock is used up
// in order, so two bills sharing a field never count the same core twice.
// Units then go to the first uncovered bill until it is complete, then to the
// next. Rounds follow the three-copy ceiling: first one attempt for every item
// with no usable copy, then a second attempt for those and a first for items
// holding one copy, then the last round. A bill never asks past three copies.
function chooseBillSupply(units, { source = new Map(), at = new Map(), reserved = [], bills = [] } = {}) {
  const sourcePool = new Map(source);
  const pools = new Map([...at].map(([stationID, held]) => [Number(stationID), new Map(held)]));
  const assigned = new Map();
  let left = Math.max(0, Math.floor(Number(units) || 0));
  const settle = (bill, generate) => {
    const station = (bill.stations || []).find(stationID => coversBill(pools.get(Number(stationID)), bill));
    if (station !== undefined) { spend(pools.get(Number(station)), bill); return; }
    if (coversBill(sourcePool, bill)) { spend(sourcePool, bill); return; }
    for (const core of bill.datacores) {
      const have = sourcePool.get(core.typeID) || 0, used = Math.min(have, core.quantity);
      sourcePool.set(core.typeID, have - used);
      if (!generate) continue;
      const give = Math.min(left, core.quantity - used);
      if (give > 0) { assigned.set(core.typeID, (assigned.get(core.typeID) || 0) + give); left -= give; }
    }
  };
  for (const bill of reserved) settle({ ...bill, stations: bill.stations || [...pools.keys()] }, false);
  for (let round = 0; round < COPY_LIMIT && left > 0; round += 1) {
    for (const bill of bills) {
      if ((Number(bill.copies) || 0) > round) continue;
      settle(bill, true);
      if (!(left > 0)) break;
    }
  }
  return [...assigned].map(([typeID, quantity]) => ({ typeID, quantity })).sort((a, b) => a.typeID - b.typeID);
}

// The datacore lane's ordinary supply for one stage run. `view()` returns the
// shared review above (built lazily, once per run, and dropped with it).
// Workplaces: a faction whose researchers already staff the source (Guristas,
// Blood Raiders, Serpentis; owner, 8 Oct 2026: "Keep that") invents only
// there; any other faction invents at its researchers' own workplaces.
// Order: pending replacements first, as the planner fetches them, then the bill
// closest to complete at the source, ties in the planner's catalog order, so
// the bill in progress is finished before another one is started.
function createDatacoreSupply({ view, pool, livingState = {}, factionOf }) {
  let cargo = null;
  // Receipted Manufacturer cargo still travelling, by faction and destination:
  // one pass over the flights for the whole run.
  function travelling(factionID) {
    if (!cargo) {
      cargo = new Map();
      for (const flight of Object.values(livingState.flights || {})) {
        const trip = flight?.manufacturerTrip;
        if (!trip?.cargoToken) continue;
        const operation = pool.getOperation?.(trip.corporationID, trip.cargoToken);
        if (operation?.status !== "in-transit" || Number(factionOf(trip.corporationID)) !== Number(trip.factionID)) continue;
        const key = `${Number(trip.factionID)}:${Number(trip.destinationStationID)}`;
        if (!cargo.has(key)) cargo.set(key, new Map());
        const held = cargo.get(key);
        for (const item of operation.items || []) held.set(Number(item.typeID), (held.get(Number(item.typeID)) || 0) + Number(item.quantity));
      }
    }
    return stationID => cargo.get(`${Number(factionID)}:${Number(stationID)}`) || new Map();
  }
  const memo = new Map();
  function plan(factionID, sourceStationID) {
    const key = `${Number(factionID)}:${Number(sourceStationID)}`;
    if (memo.has(key)) return memo.get(key);
    const review = view();
    const result = { bills: [], stations: [], sourceStationID: Number(sourceStationID) };
    memo.set(key, result);
    if (!review || !(Number(sourceStationID) > 0)) return result;
    const staffed = review.staffed(factionID);
    const firstWorker = new Map();
    for (const worker of review.workers) {
      if (Number(factionOf(worker.corporationID)) !== Number(factionID)) continue;
      const atSource = Number(worker.stationID) === Number(sourceStationID);
      if (staffed ? !atSource : atSource) continue;
      const stationKey = `${Number(worker.corporationID)}:${Number(worker.stationID)}`;
      if (!firstWorker.has(stationKey)) firstWorker.set(stationKey, worker);
    }
    const byProduct = new Map();
    let order = 0;
    for (const worker of [...firstWorker.values()].sort((a, b) => Number(a.stationID) - Number(b.stationID) ||
        Number(a.corporationID) - Number(b.corporationID))) {
      for (const bill of review.billsAt(worker)) {
        const existing = byProduct.get(bill.productTypeID);
        if (existing) { if (!existing.stations.includes(bill.stationID)) existing.stations.push(bill.stationID); continue; }
        if (!review.startable(bill)) continue;
        byProduct.set(bill.productTypeID, { productTypeID: bill.productTypeID, datacores: bill.datacores,
          demandDriven: bill.demandDriven, stations: [bill.stationID], order: order++, copies: bill.usableCopies });
      }
    }
    const stations = [...new Set([...byProduct.values()].flatMap(bill => bill.stations))].sort((a, b) => a - b);
    const types = [...new Set([...byProduct.values()].flatMap(bill => bill.datacores.map(core => core.typeID)))];
    const source = new Map(types.map(typeID => [typeID, Number(salePile.billAvailable(pool, factionID, typeID, sourceStationID)) || 0]));
    const carried = travelling(factionID);
    const at = new Map(stations.filter(stationID => stationID !== Number(sourceStationID)).map(stationID => {
      const held = new Map(carried(stationID));
      for (const typeID of types) held.set(typeID, (held.get(typeID) || 0) + (Number(salePile.billAvailable(pool, factionID, typeID, stationID)) || 0));
      return [stationID, held];
    }));
    const missing = bill => bill.datacores.reduce((sum, core) => sum + Math.max(0, core.quantity - (source.get(core.typeID) || 0)), 0);
    result.bills = [...byProduct.values()].sort((a, b) => Number(b.demandDriven) - Number(a.demandDriven) ||
      missing(a) - missing(b) || a.order - b.order);
    result.stations = stations;
    result.source = source;
    result.at = at;
    return result;
  }
  return {
    // { bills, choose(units, reserved, credited) } for one faction lane.
    // `reserved` are the grounded bills served first; `credited` the cores the
    // priority lane adds to the source in this same lot.
    get(factionID, sourceStationID) {
      const current = plan(factionID, sourceStationID);
      const carried = travelling(factionID);
      // The grounded bills may name fields no ordinary bill uses; read those too
      // (a few point reads), so their stock is used up where it really is.
      const pools = (reserved, credited) => {
        const source = new Map(current.source || []);
        const at = new Map([...(current.at || [])].map(([stationID, held]) => [stationID, new Map(held)]));
        for (const bill of reserved) for (const core of bill.datacores || []) {
          const typeID = Number(core.typeID);
          // Grounded bills are demand-driven: the sale pile never holds back their own fields.
          if (!source.has(typeID)) source.set(typeID, Number(salePile.billAvailable(pool, factionID, typeID, sourceStationID, true)) || 0);
          for (const [stationID, held] of at) if (!held.has(typeID)) {
            held.set(typeID, (carried(stationID).get(typeID) || 0) + (Number(salePile.billAvailable(pool, factionID, typeID, stationID, true)) || 0));
          }
        }
        for (const item of credited || []) source.set(Number(item.typeID), (source.get(Number(item.typeID)) || 0) + Number(item.quantity));
        return { source, at };
      };
      // A grounded pilot's bill is served by the priority lane first; the same
      // item is not supplied twice as an ordinary bill in that review.
      const ordinaryBills = reserved => {
        const served = new Set(reserved.map(bill => Number(bill.productTypeID)));
        return current.bills.filter(bill => !served.has(bill.productTypeID));
      };
      return {
        bills: current.bills,
        choose: (units, reserved = [], credited = []) => chooseBillSupply(units, { ...pools(reserved, credited),
          reserved: reserved.map(bill => ({ datacores: bill.datacores, stations: current.stations })),
          bills: ordinaryBills(reserved) }),
      };
    },
  };
}

module.exports = { COPY_LIMIT, createResearchBills, chooseBillSupply, createDatacoreSupply };
