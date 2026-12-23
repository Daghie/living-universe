"use strict";

const { MINERALS, settings } = require("./mineralReserveConfig");
const { rates } = require("./factionResourceUsage");
const moonBelts = require("./moonBeltPolicy");
const { isUpperMiningWing } = require("./miningMissions/miningOrderOwnership");
const REVISION = 2;
const FACTIONS = Object.freeze([500001, 500002, 500003, 500004, 500010, 500011, 500012, 500019, 500020]);
const ACTIVE_FREIGHT = new Set(["reserving", "in_transit", "delivery_pending"]);
const n = value => Number.isFinite(Number(value)) ? Math.max(0, Math.trunc(Number(value))) : 0;
const add = (map, id, quantity) => map.set(id, Math.min(Number.MAX_SAFE_INTEGER, (map.get(id) || 0) + n(quantity)));

// Cost current, validated fits. A full real mining wing and two existing escort
// pilots come first. The remaining places sample the faction's roles in stable
// roster order, round-robin. This never changes pilots, fits, grants or custody.
// b30 econ pulse slices: it pauses (`yield`) before each selected pilot's fit is
// costed (a fit and a recipe per item); burstForFaction drives it straight through.
function burstForFaction(factionID, d, count, work) {
  const steps = burstSteps(factionID, d, count, work);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function* burstSteps(factionID, d, count, work) {
  const actors = d.actorsByFaction.get(factionID) || [];
  const mining = (d.flightsByFaction.get(factionID) || []).filter(flight => flight.family === "miner")
    .sort((a, b) => (b.actorIDs?.length || 0) - (a.actorIDs?.length || 0) || String(a.flightID).localeCompare(String(b.flightID)))[0];
  const byID = new Map(actors.map(actor => [actor.actorID, actor]));
  const selected = new Map();
  for (const id of mining?.actorIDs || []) if (byID.has(id)) selected.set(id, byID.get(id));
  const escorts = actors.filter(actor => actor.role === "escort");
  for (const actor of escorts.slice(0, 2)) selected.set(actor.actorID, actor);
  const roles = new Map();
  for (const actor of actors) {
    if (!roles.has(actor.role)) roles.set(actor.role, []);
    roles.get(actor.role).push(actor);
  }
  for (let cursor = 0; selected.size < count && cursor < actors.length; cursor++) {
    for (const roster of roles.values()) {
      const actor = roster[cursor];
      if (actor && selected.size < count) selected.set(actor.actorID, actor);
    }
  }
  const quantities = new Map(), blockers = [];
  for (const actor of selected.values()) {
    yield;
    work.fitsCosted++;
    let fit;
    try { fit = d.fit(actor); }
    catch { blockers.push(`FIT_UNAVAILABLE:${actor.actorID}`); continue; }
    if (!fit?.items?.length || Number(fit.shipTypeID) !== Number(actor.shipTypeID)) {
      blockers.push(`FIT_UNAVAILABLE:${actor.actorID}`); continue;
    }
    for (const item of fit.items) {
      work.recipeLookups++;
      let recipe;
      try { recipe = d.recipe(item.typeID, actor.corporationID); }
      catch { blockers.push(`RECIPE_UNAVAILABLE:${item.typeID}`); continue; }
      if (!recipe?.materials?.length) { blockers.push(`RECIPE_UNAVAILABLE:${item.typeID}`); continue; }
      const runs = Math.ceil(item.quantity / Math.max(1, n(recipe.productQuantityPerRun)));
      for (const material of recipe.materials) add(quantities, Number(material.typeID),
        runs * n(material.quantityPerRun ?? material.quantity));
    }
  }
  if (!mining) blockers.push("MINING_WING_UNAVAILABLE");
  if (escorts.length < 2) blockers.push("MINING_ESCORTS_UNAVAILABLE");
  if (selected.size < count) blockers.push("BURST_ROSTER_INCOMPLETE");
  return { fits: selected.size, miningFlightID: mining?.flightID || null,
    escortActorIDs: escorts.slice(0, 2).map(actor => actor.actorID), quantities,
    blockers: [...new Set(blockers)].slice(0, 32) };
}

// A capture belongs to one minute policy operation. Callers pass already
// authorized station views and immutable yield profiles. Every source is
// indexed once; selections and Monitor polls do no source work.
//
// b30 econ pulse slices (DESIGN-b30-econ-pulse-slices-20261121.md): at 10k this build
// held the game thread 105-117 ms in one call. One body, two drivers: policySteps
// pauses (`yield`) only in the costly loops -- before each pilot, each flight, each
// faction and each costed burst fit. buildPolicy drives it straight through (every
// caller outside the pulse, and the tests); buildPolicyAsync gives the event loop a
// turn when the pulse's slice is spent.
//
// What may move during a pause (R14 MUST 1): every count of stock -- balances (ready,
// ore potential), industry jobs and pending runs (in use, reserved ore, promised),
// freight jobs (inbound) and pending deposits (promised) -- is read in the FIRST part,
// before any pause, in the same turn as the balances and usage snapshots the caller
// took. A unit moving between two of them later is seen at that one instant, never
// in both and never in neither. Only who flies is read after a pause: rosters, miner
// wings' hold capacity, ice source systems and the burst fits.
//
// One-time captures stay one-time (R14 MUST 3): deps.balances and deps.usage are
// snapshots the caller took once, and every per-build cache lives in the caller's
// deps for this one build. Nothing here re-reads them per part.
function buildPolicy(state, deps, nowMs) {
  const steps = policySteps(state, deps, nowMs);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// The pulse form. `workBudget.due()` is the only clock read (no new clock); the
// checkpoint and its yield run only when the 4 ms slice is spent. A budget without
// due() runs the build straight through, as buildTargetsAsync does.
async function buildPolicyAsync(state, deps, nowMs, workBudget) {
  const due = typeof workBudget?.due === "function" ? workBudget.due : null;
  const steps = policySteps(state, deps, nowMs);
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value;
    if (due && due()) await workBudget.checkpoint();
  }
}

// b30 econ pulse slices: build the policy and its mining plan, then swap both in at
// once -- and only into the state the build started from (R14 MUST 2). With pauses
// inside the build, a reader between the two used to be able to see a new policy
// without its mining plan; readers now see the previous complete policy until the swap.
// A state replaced during a pause (reload, reset), or a universe the tick no longer
// hands in, gets nothing from this build. `build(state)` and `plan(policy, state)` are
// the caller's (refreshMineralPolicy in livingEconomyRuntime.js).
async function captureInto({ getState, startState, livingStateIsCurrent = () => true, build, plan }) {
  const built = await build(startState);
  built.mining = await plan(built, startState);
  const current = getState();
  if (current !== startState || livingStateIsCurrent() !== true) {
    return { swapped: false, policy: current ? current.mineralReservePolicy || null : null };
  }
  startState.mineralReservePolicy = built;
  return { swapped: true, policy: built };
}

function* policySteps(state, deps, nowMs) {
  const config = settings(deps.config), work = { balanceRows: 0, usageRows: 0,
    actorRows: 0, flightRows: 0, fitsCosted: 0, recipeLookups: 0, jobs: 0, runs: 0, deposits: 0 };
  const employer = deps.employer, catalog = deps.catalog;
  // Every refined ice coproduct needs its own bootstrap and measured-use floor,
  // including products not yet consumed by a factory. Read the catalog once.
  const iceTypes = (catalog.TRADE_GOODS || []).filter(good => good.category === "ice_product").map(good => good.typeID);
  const iceSet = new Set(iceTypes); // pirate factions only below: empire policy rows stay unchanged
  const bases = new Map();
  for (const station of deps.stations) {
    const owner = employer(station.corporationID);
    if (owner && station.factionResourceAccess === true) bases.set(`${owner.factionID}:${station.stationID}`, { ...station, factionID: owner.factionID });
  }
  const onlineMs = n(deps.usage?.clock?.onlineMs), usage = new Map(), usedTypes = new Map(), dockHoldings = new Map();
  for (const row of deps.usage?.rows || []) {
    work.usageRows++; usage.set(`${row.factionID}:${row.stationID}:${row.typeID}`, row);
    const key = `${row.factionID}:${row.stationID}`;
    if (!usedTypes.has(key)) usedTypes.set(key, []);
    usedTypes.get(key).push(row.typeID);
  }
  const holdings = new Map(), potential = new Map(), familyRows = new Map();
  const reservedOre = new Map(), inUse = new Map(), promised = new Map();
  for (const job of Object.values(state.industryJobs || {})) {
    work.jobs++;
    if (!["reserving", "running", "output_pending"].includes(job.status)) continue;
    const factionID = employer(job.corporationID)?.factionID;
    for (const input of job.inputs || []) {
      if (job.reservedInputTypeIDs?.includes(input.typeID)) add(inUse, `${factionID}:${input.typeID}`, input.quantity);
      else if (job.status === "reserving") add(reservedOre, `${factionID}:${job.stationID}:${input.typeID}`, input.quantity);
    }
  }
  for (const run of Object.values(state.reprocessingRuns || {})) {
    work.runs++; if (run.status !== "pending") continue;
    const factionID = employer(run.corporationID)?.factionID;
    if (!run.oreDebitedAtMs) add(reservedOre, `${factionID}:${run.stationID}:${run.oreTypeID}`, run.oreUnits);
    for (const output of run.outputs || []) if (!run.creditedTypeIDs?.includes(output.typeID) && !require("./refineryIdentity").isHeld(run, output.typeID)) add(promised, `${factionID}:${output.typeID}`, output.quantity);
  }
  for (const row of deps.balances) {
    work.balanceRows++;
    const station = bases.get(`${row.factionID}:${row.stationID}`);
    if (!station || !(row.available > 0)) continue;
    const id = `${row.factionID}:${row.typeID}`;
    add(holdings, id, row.available);
    add(dockHoldings, `${row.factionID}:${row.stationID}:${row.typeID}`, row.available);
    const good = catalog.getGood(row.typeID);
    if (catalog.CATEGORY.RAW_ICE && good?.category === catalog.CATEGORY.RAW_ICE) {
      // Raw ice a pirate dock is about to refine already covers its ice-product
      // need (blocks reserved by a pending run are counted once, as promised output).
      const icePortion = deps.portion(row.typeID, station.stationID);
      if (icePortion) {
        const free = Math.max(0, row.available - (reservedOre.get(`${row.factionID}:${row.stationID}:${row.typeID}`) || 0));
        const whole = Math.floor(free / icePortion.portionSize);
        for (const [typeID, amount] of icePortion.perPortion) add(potential, `${row.factionID}:${typeID}`, Math.floor(amount * whole));
      }
      continue;
    }
    if (good?.category !== catalog.CATEGORY.ORE) continue;
    const portion = deps.portion(row.typeID, station.stationID);
    if (!portion) continue;
    const freeQuantity = Math.max(0, row.available - (reservedOre.get(`${row.factionID}:${row.stationID}:${row.typeID}`) || 0));
    const portions = Math.floor(freeQuantity / portion.portionSize);
    const outputs = [...portion.perPortion].map(([typeID, amount]) => ({ typeID, quantity: Math.floor(amount * portions) }));
    for (const output of outputs) add(potential, `${row.factionID}:${output.typeID}`, output.quantity);
    const family = deps.family(row.typeID) || moonBelts.ore(row.typeID)?.family || good.name;
    const key = `${row.factionID}:${family}`;
    if (!familyRows.has(key)) familyRows.set(key, { family, grades: [], outputs: new Map() });
    const group = familyRows.get(key);
    group.grades.push({ typeID: row.typeID, name: good.name, stationID: row.stationID, quantity: row.available,
      freeQuantity, remainder: freeQuantity % portion.portionSize, efficiency: portion.efficiency });
    for (const output of outputs) add(group.outputs, output.typeID, output.quantity);
  }
  // The last read of stock counts (MUST 1 above): freight jobs and pending deposits join
  // the balances, jobs and runs read so far in this one part, before the first pause.
  const inbound = new Map();
  for (const job of Object.values(state.jobs || {})) {
    work.jobs++;
    if (!job.factionLogistics || !ACTIVE_FREIGHT.has(job.status) || job.status === "reserving" ||
        !bases.has(`${job.factionID}:${job.destinationStationID}`)) continue;
    if (catalog.getGood(job.typeID)?.category === catalog.CATEGORY.ORE) {
      const portion = deps.portion(job.typeID, job.destinationStationID);
      if (portion) for (const [typeID, amount] of portion.perPortion) add(inbound, `${job.factionID}:${typeID}`,
        Math.floor(amount * Math.floor(job.quantity / portion.portionSize)));
    } else add(inbound, `${job.factionID}:${job.typeID}`, job.quantity);
  }
  for (const deposit of Object.values(state.miningDeposits || {})) {
    work.deposits++; if (deposit.status !== "pending") continue;
    const factionID = employer(deposit.corporationID)?.factionID;
    const plan = deposit.pirateOreSettlement;
    if (!bases.has(`${factionID}:${deposit.destinationStationID}`)) continue;
    const kept = plan && deps.receipt(plan) ? [] : plan?.keptItems || deposit.ore || [];
    const surplus = plan?.retainedSurplusItems && !deps.receipt({ ...plan, token: plan.retainedSurplusToken }) ? plan.retainedSurplusItems : [];
    for (const ore of [...kept, ...surplus]) {
      if (deposit.creditedTypeIDs?.includes(ore.typeID)) continue;
      const portion = deps.portion(ore.typeID, deposit.destinationStationID);
      if (!portion) continue;
      for (const [typeID, amount] of portion.perPortion) add(promised, `${factionID}:${typeID}`,
        Math.floor(amount * Math.floor(ore.quantity / portion.portionSize)));
    }
  }
  // Who flies, from here on (pauses between rows). A snapshot of the rows is taken once;
  // a pilot or flight removed or replaced since is skipped, one added waits for the next
  // build (the targets walk's rule, item D).
  const actorsByFaction = new Map(), flightsByFaction = new Map(), minerIDs = new Set(), manufacturerStations = new Set();
  const miningCapacityByCorporation = new Map();
  const miningIceTypesByCorporation = new Map();
  const requiredIceTypesByCorporation = new Map();
  const liveActors = deps.livingState?.actors || {};
  for (const [actorKey, actor] of Object.entries(liveActors)) {
    yield;
    if (liveActors[actorKey] !== actor) continue;
    work.actorRows++; const factionID = employer(actor.corporationID)?.factionID;
    if (!factionID) continue;
    if (!actorsByFaction.has(factionID)) actorsByFaction.set(factionID, []);
    actorsByFaction.get(factionID).push(actor);
    if (actor.role === "miner") minerIDs.add(actor.actorID);
    if (actor.role === "manufacturer") manufacturerStations.add(`${factionID}:${actor.manufacturerWorkplaceStationID || actor.homeStationID}`);
  }
  const liveFlights = deps.livingState?.flights || {};
  for (const [flightKey, flight] of Object.entries(liveFlights)) {
    yield;
    if (liveFlights[flightKey] !== flight) continue;
    work.flightRows++; const factionID = employer(flight.homeCorporationID)?.factionID;
    if (!factionID) continue;
    if (!flightsByFaction.has(factionID)) flightsByFaction.set(factionID, []);
    flightsByFaction.get(factionID).push(flight);
    if (flight.family === "miner" && isUpperMiningWing(flight) && deps.iceSourceTypes) {
      if (!miningIceTypesByCorporation.has(flight.homeCorporationID)) miningIceTypesByCorporation.set(flight.homeCorporationID, new Set());
      for (const typeID of deps.iceSourceTypes(flight)) miningIceTypesByCorporation.get(flight.homeCorporationID).add(typeID);
    }
    if (flight.family === "miner" && isUpperMiningWing(flight) && deps.requiredIceSourceTypes) {
      if (!requiredIceTypesByCorporation.has(flight.homeCorporationID)) requiredIceTypesByCorporation.set(flight.homeCorporationID, new Set());
      for (const typeID of deps.requiredIceSourceTypes(flight)) requiredIceTypesByCorporation.get(flight.homeCorporationID).add(typeID);
    }
    if (flight.family === "miner" && isUpperMiningWing(flight) && !flight.pirateMining && deps.miningCapacity) {
      miningCapacityByCorporation.set(flight.homeCorporationID, Math.max(
        miningCapacityByCorporation.get(flight.homeCorporationID) || 0, deps.miningCapacity(flight)));
    }
  }
  for (const roster of actorsByFaction.values()) roster.sort((a, b) => String(a.actorID).localeCompare(String(b.actorID)));
  // One faction at a time, with its burst fits costed one pilot at a time.
  const factions = [];
  for (const factionID of FACTIONS) {
    yield;
    const burst = yield* burstSteps(factionID, { ...deps, actorsByFaction, flightsByFaction }, config.burstShips, work);
    factions.push(factionRow(factionID, burst));
  }
  return { revision: REVISION, capturedAtMs: nowMs, onlineMs, config, factions, work,
    bootstrap: deps.usage?.bootstrap || { revision: 0 } };

  function factionRow(factionID, burst) {
    const stations = [...bases.values()].filter(base => base.factionID === factionID);
    const targets = stations.map(station => {
      const quantities = {}, needs = {};
      const productionBase = manufacturerStations.has(`${factionID}:${station.stationID}`);
      const typeIDs = new Set([...MINERALS.map(m => m.typeID), ...iceTypes, ...burst.quantities.keys(),
        ...(usedTypes.get(`${factionID}:${station.stationID}`) || [])]);
      for (const typeID of typeIDs) {
        const good = catalog.getGood(typeID);
        if (good?.category === catalog.CATEGORY.ORE) continue;
        const rate = rates(usage.get(`${factionID}:${station.stationID}:${typeID}`), onlineMs);
        // A reserve dock gets no second 24-ship manufacturing burst. Production
        // bases each retain their own three-day use and complete recovery burst.
        const recovery = (!productionBase || station.reserveOnly || station.pirateReserveDock && !station.pirateFacility) ? 0 : burst.quantities.get(typeID) || 0;
        quantities[typeID] = Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(Math.max(good?.targetQuantity || 0, (rate.usedPerDay || 0) * config.workingDays + recovery)));
        // What manufacturing really consumes of an ice product (measured use plus
        // the recovery burst), without the generic shelf target. Additive: no
        // existing target changes.
        const need = Math.ceil((rate.usedPerDay || 0) * config.workingDays + recovery);
        if (factionID > 500005 && need > 0 && iceSet.has(typeID)) needs[typeID] = need;
      }
      return { stationID: station.stationID, corporationID: station.corporationID, systemID: station.systemID,
        name: station.name, reserveOnly: Boolean(station.reserveOnly || station.pirateReserveDock && !station.pirateFacility),
        productionBase, quantities, working: { ...quantities }, needs };
    });
    const minerals = MINERALS.map(mineral => {
      const address = `${factionID}:${mineral.typeID}`;
      const ready = holdings.get(address) || 0, working = targets.reduce((sum, base) => sum + (base.quantities[mineral.typeID] || 0), 0);
      let burn = 0, intake = 0;
      for (const station of stations) {
        const rate = rates(usage.get(`${factionID}:${station.stationID}:${mineral.typeID}`), onlineMs);
        burn += rate.usedPerDay || 0; intake += rate.refinedPerDay || 0;
      }
      const strategic = config["strategic" + mineral.name], sellFloor = Math.max(strategic, working), net = intake - burn;
      // Place the shared floor where production uses this mineral. Before a
      // measured sample exists, working requirements provide the weights. No
      // allocation changes custody and the sum is exactly the faction floor.
      const weights = stations.map(station => rates(usage.get(`${factionID}:${station.stationID}:${mineral.typeID}`), onlineMs).usedPerDay || 0);
      if (!weights.some(value => value > 0)) targets.forEach((base, i) => { weights[i] = base.working[mineral.typeID] || 0; });
      if (!weights.some(value => value > 0)) weights.fill(1);
      const totalWeight = weights.reduce((sum, value) => sum + value, 0);
      let assigned = 0;
      const placement = targets.map((base, i) => {
        const share = i === targets.length - 1 ? strategic - assigned : Math.floor(strategic * weights[i] / totalWeight);
        assigned += share;
        base.quantities[mineral.typeID] = Math.max(base.working[mineral.typeID] || 0, share);
        const rate = rates(usage.get(`${factionID}:${base.stationID}:${mineral.typeID}`), onlineMs);
        return { stationID: base.stationID, name: base.name, corporationID: base.corporationID,
          working: base.working[mineral.typeID] || 0, strategic: share,
          ready: dockHoldings.get(`${factionID}:${base.stationID}:${mineral.typeID}`) || 0,
          burnPerDay: rate.usedPerDay, refinedPerDay: rate.refinedPerDay };
      });
      return { typeID: mineral.typeID, name: mineral.name, strategic, working, sellFloor, ready,
        inUse: inUse.get(address) || 0, inbound: inbound.get(address) || 0,
        orePotential: potential.get(address) || 0, promised: promised.get(address) || 0,
        shortfall: Math.max(0, sellFloor - ready - (potential.get(address) || 0) - (promised.get(address) || 0) - (inbound.get(address) || 0)),
        saleable: Math.max(0, ready - sellFloor), burnPerDay: onlineMs ? burn : null,
        refinedPerDay: onlineMs ? intake : null, netPerDay: onlineMs ? net : null,
        daysOfCover: burn > 0 ? ready / burn : null,
        daysToStrategic: ready >= strategic ? 0 : net > 0 ? (strategic - ready) / net : null,
        growth: onlineMs ? net > 0 ? "growing" : "no-positive-growth" : "unknown",
        sampleOnlineMs: rates(null, onlineMs).windowMs,
        bases: placement,
      };
    });
    const materials = [...new Set(targets.flatMap(base => Object.keys(base.working).map(Number)))].filter(typeID => !MINERALS.some(m => m.typeID === typeID))
      .map(typeID => {
        const address = `${factionID}:${typeID}`, working = targets.reduce((sum, base) => sum + (base.working[typeID] || 0), 0);
        const covered = (holdings.get(address) || 0) + (potential.get(address) || 0) + (promised.get(address) || 0) + (inbound.get(address) || 0);
        const row = { typeID, name: catalog.getGood(typeID)?.name, working, sellFloor: working,
          ready: holdings.get(address) || 0,
          shortfall: Math.max(0, working - covered) };
        if (iceSet.has(typeID)) {
          row.covered = covered;
          row.requiredMinimum = config.iceProductMinimum;
          row.minimumShortfall = Math.max(0, config.iceProductMinimum - covered);
        }
        if (factionID > 500005 && iceSet.has(typeID)) {
          row.need = targets.reduce((sum, base) => sum + (base.needs[typeID] || 0), 0);
          row.covered = covered;
          row.needShortfall = Math.max(0, row.need - covered);
        }
        return row;
      });
    return { factionID, minerals, materials, bases: targets,
      miners: (flightsByFaction.get(factionID) || []).filter(flight => flight.family === "miner" && flight.actorIDs?.some(id => minerIDs.has(id)))
        .map(flight => ({ corporationID: flight.homeCorporationID, stationID: flight.homeStationID, flightID: flight.flightID,
          capacityM3: miningCapacityByCorporation.get(flight.homeCorporationID) || 0 }))
        .map(miner => ({ ...miner, ...(deps.iceSourceTypes ? { iceTypeIDs: [...(miningIceTypesByCorporation.get(miner.corporationID) || [])] } : {}) }))
        .map(miner => ({ ...miner, ...(deps.requiredIceSourceTypes ? { requiredIceTypeIDs: [...(requiredIceTypesByCorporation.get(miner.corporationID) || [])] } : {}) }))
        .filter((row, i, rows) => rows.findIndex(other => other.corporationID === row.corporationID) === i),
      burst: { fits: burst.fits, miningFlightID: burst.miningFlightID, escortActorIDs: burst.escortActorIDs, blockers: burst.blockers },
      confidence: onlineMs < 86_400_000 ? "bootstrap" : "measured-online-use",
      families: [...familyRows].filter(([key]) => key.startsWith(factionID + ":")).map(([, group]) =>
        ({ ...group, outputs: [...group.outputs].map(([typeID, quantity]) => ({ typeID, typeName: catalog.getGood(typeID)?.name, quantity })) })) };
  }
}

function stationView(station, policy) {
  const faction = policy?.factions?.find(row => row.factionID === Number(station.factionID));
  const base = faction?.bases?.find(row => row.stationID === Number(station.stationID));
  return station.factionResourceAccess && base ? { ...station,
    mineralReserveTargets: base.working, mineralReservePlacementTargets: base.quantities,
    mineralReserveRevision: policy.revision } : station;
}

// Recheck current legal holdings at listing time. The captured quantities are a
// Monitor sample, never permission to spend stale stock. One mineral's excess is
// independent of every other mineral's gap (#254/#264 owner, 3 October 2026: minerals above their own target may be sold).
function saleable(policy, factionID, typeID, ready) {
  const mineral = policy?.factions?.find(row => row.factionID === Number(factionID))?.minerals?.find(row => row.typeID === Number(typeID));
  return mineral ? Math.max(0, n(ready) - mineral.sellFloor) : 0;
}
module.exports = { REVISION, FACTIONS, buildPolicy, buildPolicyAsync, captureInto, stationView, saleable, burstForFaction };
