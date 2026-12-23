"use strict";
const { failItem } = require("../../../_secondary/economyFailureIsolation");

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
// The production owners, not the empire employers: the pirate corporations are
// employers of pilots and haulers too. With the empire-only list a pirate pilot
// produced no target and a pirate hauler no job, so stock a pirate faction
// already held could never be freighted to the pilots who needed it.
const employers = require(path.join(__dirname, "./factionProductionOwners"));
const territories = require("./livingTerritories");
const lendableStock = require("./livingLendableStock");
const refineEarmarks = require("./livingRefineEarmarks");
const headquartersFreight = require("../../../_secondary/pirateHeadquartersFreight");
const planetTrip = require("../../../_secondary/planetaryOperators/planetTrip");
const deliveryQueue = require("../../../_secondary/factionDeliveryQueue");
const { dispatchClass, createFreightDispatchOrder } = require("../../../_secondary/freightDispatchOrder");
const { MAX_SOURCES } = require("../../../_secondary/freightSourceSelector");
const itemKey = (factionID, stationID, typeID) => `${factionID}:${stationID}:${typeID}`;
const ACTIVE = new Set(["planet_trip", "reserving", "in_transit", "delivery_pending", "return_pending", "returned_held", "return_release_pending"]);
const freightGoods = new Map();
// A stock-only target is served after every ordinary one: its priority is scaled
// far below anything a shortfall/target ratio (at most a few) can reach.
const STOCK_RANK_WEIGHT = 1e-6;
const haulerMoveup = require("../../../_secondary/haulerMoveup");
const actorLoadout = require("../governance/actorLoadout");
// A pilot with no hull is ranked above every other demand: nothing else in the
// faction moves until the pilot that would move it has a ship. A grounded pilot
// whose flight can itself carry freight ranks above the other grounded pilots,
// because supplying it adds hauling capacity for the rest.
const GROUNDED_RANK_WEIGHT = 1e3;
const GROUNDED_CAPACITY_RANK_WEIGHT = 1e6;

// Private inventory can hold fittings outside the public market's small basket.
// Resolve their real packaged size without adding them to public market seeding.
function logisticsGood(catalog, typeID) {
  const listed = catalog.getGood(typeID);
  if (listed) return listed;
  if (freightGoods.has(typeID)) return freightGoods.get(typeID);
  const item = require("../../../services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID);
  if (!item) return null;
  const volume = require("../../../services/inventory/itemStore").getPackagedVolumeForType(typeID, item);
  if (!(volume > 0)) return null;
  const good = { typeID: Number(typeID), name: item.name, volume,
    category: item.categoryID === 6 ? catalog.CATEGORY.SHIP : catalog.CATEGORY.COMBAT_MODULE,
    // Native basePrice is metadata, not a per-unit LU sale quote. Unknown
    // cargo can still be sized and hauled, but must wait for catalog pricing.
    priceAnchor: 0, saleBlocker: "UNCATALOGUED_ITEM_UNPRICED", shipmentQuantity: 10000 };
  freightGoods.set(typeID, good);
  return good;
}

// Faction freight moves on real haulers only. Cargo custody exists on a pilot whose
// role is "hauler" and on nobody else (livingEconomyRuntime.actorCarriesFreight), and
// the loading order starts at the front of the roster, so the flight must open with
// one. An escort wing (family "convoy", roles escort), a shuttle, courier or market
// operator flight has no hull that could hold the cargo: assigning it moved stock
// on paper with nothing aboard. The same rule as station collection's hasCargoHauler.
function hasCargoHauler(flight, livingState) {
  const roster = Array.isArray(flight?.actorIDs) ? flight.actorIDs : [];
  return ["hauler", "convoy"].includes(flight?.family) && roster.length > 0 &&
    livingState?.actors?.[roster[0]]?.role === "hauler";
}

let defaultResolveFit;
function resolveDeploymentFit(actor) {
  defaultResolveFit ||= require("./livingDeploymentFits").createDeploymentFitResolver(require("../npcData"));
  return defaultResolveFit(actor);
}

// The operator's reserve depth as running code reads it: freight's spare demand
// and the mining refit review's protection share this one reader (101 FA-3).
function configuredReserveDepth() {
  return require("./livingModuleHost").applyClamp(require("./livingModuleClamps").livingUniverse.corporationStockReserveDepth,
    require(path.join(__dirname, "../../../config")));
}

// Targets include the pending replacement queue and the configured number of
// spare complete fits per assigned pilot. A grounded pilot also needs its initial issue. Inbound
// cargo counts towards a target, but cannot be consumed until delivered.
//
// b29 T2 item D step 2: one body for both forms. It pauses (`yield`) before each
// reserve base, actor and request row; buildTargets runs it straight through and
// never yields, buildTargetsAsync gives the event loop a turn whenever the pulse's
// work budget is spent. Across a pause the rest of the server runs:
// - actors: the walk is over a snapshot of the actor table taken once; an actor
//   removed or replaced since is skipped (the next pulse counts the new one);
// - flights, issued manifests and the actor's own fields are read when its turn comes;
// - stock (`pool.available`) and inbound jobs are read only in the closing loop,
//   which never pauses, so every shortfall is from one instant after the last pause.
// The access view is the caller's: freight passes its planning snapshot (one
// territory view for the whole walk, read-only, never used to authorize a write).
function* targetsSteps({ state, livingState, pool, access, catalog, requirements, resolveFit = resolveDeploymentFit, reportFailure, nowMs = simNow(), forPurchase = false, reserveDepth = configuredReserveDepth() }) {
  const targets = new Map();
  const permissions = new Map();
  const inputs = new Map((catalog.PROCUREMENT_INPUT_GOODS || []).map(good => [good.typeID, good]));
  for (const row of pool.listBalances()) {
    try {
      const good = catalog.getGood(row.typeID);
      if (good && catalog.CATEGORY && good.category === catalog.CATEGORY.ORE) inputs.set(good.typeID, good);
    } catch (error) {
      failItem(state, "factionFreightPlanning", row, error, nowMs, reportFailure);
    }
  }
  function add(corporationID, stationID, typeID, quantity, demandClass = "replacement", factory = false, spareFit = false, stockpile = 0) {
    const employer = employers.getEmployer(corporationID);
    if (!employer || (!(quantity > 0) && !(stockpile > 0))) return;
    const baseKey = `${employer.factionID}:${stationID}`;
    if (!permissions.has(baseKey)) permissions.set(baseKey, access.authorizeTransport(employer, Number(stationID)));
    if (!permissions.get(baseKey)) return;
    const id = itemKey(employer.factionID, stationID, typeID);
    const row = targets.get(id) || { factionID: employer.factionID, corporationID,
      stationID: Number(stationID), typeID: Number(typeID), quantity: 0, hasStock: false, hasReplacement: false,
      reserveQuantity: 0, factoryQuantity: 0, spareFitQuantity: 0 };
    row.quantity += quantity;
    if (demandClass === "moveup") row.moveupQuantity = (row.moveupQuantity || 0) + quantity;
    if (stockpile > 0) row.stockpileQuantity = Math.max(row.stockpileQuantity || 0, stockpile);
    // The spare fits per pilot, apart, for #255 Q14's finished-goods keep.
    if (spareFit) row.spareFitQuantity += quantity;
    if (!factory && demandClass !== "reserve" && demandClass !== "moveup") row.hasResupply = true;
    // The base reserve is tracked apart so a source can lend part of it to a
    // factory request (livingLendableStock); a factory request's own quantity is
    // what a destination may draw the quarter-reserve floor for.
    if (demandClass === "reserve") row.reserveQuantity += quantity;
    if (factory) row.factoryQuantity += quantity;
    // What asked for it. Base reserves ("reserve") are neither; ordinary stock
    // production's requests ("stock") are ranked below everything that is not a
    // reserve, and a target that replacement demand also contributes to keeps the
    // replacement rank.
    if (demandClass === "stock") row.hasStock = true;
    else if (demandClass !== "reserve" && demandClass !== "moveup") row.hasReplacement = true;
    if (demandClass === "grounded" || demandClass === "grounded_capacity") row.hasGrounded = true;
    if (demandClass === "grounded_capacity") row.hasGroundedCapacity = true;
    targets.set(id, row);
  }
  const reserveBases = new Map((access.materialStations ? access.materialStations() :
    access.productionStations ? access.productionStations() : access.stations("industry")).map(base => [base.stationID, base]));
  for (const faction of state.mineralReservePolicy?.factions || []) for (const base of faction.bases) {
    if (!reserveBases.has(base.stationID)) reserveBases.set(base.stationID, { ...base, factionID: faction.factionID });
    for (const id of Object.keys(base.quantities)) { const good = catalog.getGood(Number(id)); if (good) inputs.set(good.typeID, good); }
  }
  for (const base of reserveBases.values()) {
    yield;
    const employer = employers.getEmployer(base.corporationID);
    const original = base.reserveOnly || base.pirateReserveDock && !base.pirateFacility
      ? catalog.getFactionReserveStation(base) : catalog.getFactionIndustryStation(base);
    const station = original && require("../../../_secondary/mineralReservePolicy").stationView(original, state.mineralReservePolicy);
    if (!station) continue;
    for (const good of inputs.values()) {
      // Owner, 3 Nov 2026: salvage is hauled only for a factory's request (added below), never to fill a shelf.
      if (!forPurchase && catalog.CATEGORY?.SALVAGE && good.category === catalog.CATEGORY.SALVAGE) continue;
      try {
        const workingReserve = lendableStock.keepsWorkingSupply(station, good.typeID);
        add(base.corporationID, base.stationID, good.typeID,
          forPurchase ? catalog.getTargetQuantity(station, good)
            : lendableStock.keepTarget(station, good.typeID, catalog), "reserve", false, false,
          !forPurchase && workingReserve ? catalog.getReserveTargetQuantity(station, good) : 0);
        const working = targets.get(itemKey(employer?.factionID, base.stationID, good.typeID));
        if (working && workingReserve) working.workingReserve = true;
        const shelf = headquartersFreight.shelfFor(base, employer, good.typeID);
        const target = shelf && targets.get(itemKey(employer.factionID, base.stationID, good.typeID));
        if (shelf && target && !forPurchase) {
          target.headquartersShelf = shelf;
          if (base.kind === "reserve" && base.pirateReserveDock) target.reserveDockShelf = true;
        }
      } catch (error) {
        failItem(state, "factionFreightPlanning", { stationID: base.stationID, typeID: good.typeID }, error, nowMs, reportFailure);
      }
    }
  }
  for (const [actorID, actor] of Object.entries(livingState.actors || {})) {
    yield;
    // Removed or replaced while the walk was paused (T2 A's rule): skip it.
    if (livingState.actors?.[actorID] !== actor) continue;
    try {
      if (!employers.getEmployer(actor.corporationID)) continue;
      const issued = actor.stockReservationID && pool.getOperation(actor.corporationID, actor.stockReservationID);
      // Most pilots already hold an issued, validated manifest. Reading that
      // durable manifest avoids rebuilding 5,000 doctrines every economy pulse.
      const currentIssue = actor.stockDrawn === true && ["issued", "reserved"].includes(issued?.status) &&
        Number(issued.shipTypeID) === Number(actor.shipTypeID) &&
        String(actor.stockReservationID).endsWith(`:${actor.doctrineID}`);
      const fit = currentIssue ? issued : resolveFit(actor);
      if (!fit) continue;
      const stationID = Number(actor.homeStationID || issued?.stationID);
      // One complete selected larger package per waiting pilot, at its home.
      // This is a derived target, so swap, loss or retirement removes it on the
      // next pass; local stock and the ordinary inbound index cover it once.
      if (haulerMoveup.waiting(actor, livingState.flights?.[actor.flightID])) {
        const primary = resolveFit(haulerMoveup.primaryActor(actor, actorLoadout));
        for (const item of primary?.items || []) {
          add(actor.corporationID, stationID, item.typeID, item.quantity, "moveup");
        }
      }
      const grounded = actor.stockDrawn !== true;
      const carriesFreight = grounded && actor.role === "hauler" &&
        ["hauler", "convoy"].includes(livingState.flights?.[actor.flightID]?.family);
      if (actor.miningFits) {
        for (const item of require("../../../_secondary/multiRoleMiningFits").reserveItems(actor, resolveFit, reserveDepth)) {
          add(actor.corporationID, stationID, item.typeID, item.quantity, grounded ? "grounded" : "replacement");
          const target = targets.get(itemKey(actor.factionID, stationID, item.typeID));
          if (target) target.miningReserveQuantity = (target.miningReserveQuantity || 0) + item.quantity;
          if (grounded && target && fit.items.some(required => required.typeID === item.typeID))
            (target.fetchWaitingPilots ||= []).push(require("../../../_secondary/shipFetchFreightLoss").waitingPilot(actor));
        }
        if (currentIssue) for (const drone of actor.droneBay || []) {
          const held = issued.items.find(item => Number(item.typeID) === Number(drone.typeID));
          add(actor.corporationID, stationID, drone.typeID,
            Math.max(0, Number(drone.quantity) - Number(held?.quantity || 0)), "replacement");
        }
        continue;
      }
      for (const item of fit.items) {
        add(actor.corporationID, stationID, item.typeID, item.quantity * reserveDepth, "replacement", false, true);
        if (grounded) {
          add(actor.corporationID, stationID, item.typeID, item.quantity, carriesFreight ? "grounded_capacity" : "grounded");
          const target = targets.get(itemKey(actor.factionID, stationID, item.typeID));
          if (target) (target.fetchWaitingPilots ||= []).push(require("../../../_secondary/shipFetchFreightLoss").waitingPilot(actor));
        }
      }
      // A reduced drone issue still needs the absent flight and the configured
      // spare flights at home. Actor bays are authored once (or upgraded at
      // boot), so this adds no doctrine lookup to the freight pulse.
      if (currentIssue) for (const drone of actor.droneBay || []) {
        const held = issued.items.find(item => Number(item.typeID) === Number(drone.typeID));
        const missing = Math.max(0, Number(drone.quantity) - Number(held?.quantity || 0));
        add(actor.corporationID, stationID, drone.typeID, missing, "replacement");
        add(actor.corporationID, stationID, drone.typeID, missing * reserveDepth, "replacement", false, true);
      }
    } catch (error) {
      failItem(state, "factionFreightPlanning", actor.actorID, error, nowMs, reportFailure);
    }
  }
  for (const row of requirements) {
    yield;
    try {
      // Pirate reserve rows expose the existing base reserve to refining and
      // mining. It was already added above, so never charge freight twice.
      if (row.demandClass === "reserve" && row.demandKind === "production_input") {
        const employer = employers.getEmployer(row.corporationID);
        const target = employer && targets.get(itemKey(employer.factionID, row.stationID, row.typeID));
        if (target && (employer.pirate || state.mineralReservePolicy)) target.reserveInputQuantity = Math.max(target.reserveInputQuantity || 0, row.remainingQuantity);
        continue;
      }
      add(row.corporationID, row.stationID, row.typeID, row.remainingQuantity, row.demandClass, row.demandKind === "production_input");
    } catch (error) {
      failItem(state, "factionFreightPlanning", row, error, nowMs, reportFailure);
    }
  }
  const inbound = new Map();
  for (const job of Object.values(state.jobs || {})) {
    if (!job.factionLogistics || !ACTIVE.has(job.status)) continue;
    const id = itemKey(job.factionID, job.destinationStationID, job.typeID);
    inbound.set(id, (inbound.get(id) || 0) + job.quantity);
  }
  for (const [id, row] of targets) {
    try {
      row.stockOnly = row.hasStock && !row.hasReplacement;
      row.available = pool.available(row.factionID, row.typeID, row.stationID);
      row.inboundQuantity = inbound.get(id) || 0;
      row.shortfall = Math.max(0, row.quantity - row.available - (inbound.get(id) || 0));
      // Never load the optional larger package at a shared item's higher rank.
      // Ordinary needs get their own missing units first; the remaining single
      // package enters only after those are covered, at the final dispatch rank.
      const ordinaryShortfall = Math.max(0, row.quantity - (row.moveupQuantity || 0) - row.available - row.inboundQuantity);
      row.moveupOnly = row.shortfall > 0 && row.moveupQuantity > 0 && ordinaryShortfall === 0;
      if (ordinaryShortfall > 0) row.shortfall = ordinaryShortfall;
      // What the factory request alone still lacks here; the rest of the shortfall
      // (reserve top-up, spare fits) stays ordinary freight.
      row.factoryNeed = Math.min(row.shortfall, Math.max(0, row.factoryQuantity - row.available - (inbound.get(id) || 0)));
      row.reserveInputNeed = Math.min(row.shortfall, Math.max(0, (row.reserveInputQuantity || 0) - row.available - (inbound.get(id) || 0)));
      if (row.headquartersShelf) row.headquartersShelfNeed = headquartersFreight.need(row, inbound.get(id) || 0);
      if (row.headquartersShelfNeed > 0) row.stockOnly = false;
    } catch (error) {
      failItem(state, "factionFreightPlanning", row, error, nowMs, reportFailure); targets.delete(id);
    }
  }
  return targets;
}

// What this walk protects at each base for the pilots who live there: their spare
// fits and the miners' reserve. A factory does not count it as its own shelf stock.
function residentReserves(targets) {
  const result = new Map();
  for (const [id, row] of targets) {
    const quantity = row.spareFitQuantity + (row.miningReserveQuantity || 0);
    if (quantity > 0) result.set(id, quantity);
  }
  return result;
}

// The one-shot form, for tests and any caller outside the pulse: never yields.
function buildTargets(options) {
  const steps = targetsSteps(options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// The pulse form. `workBudget.due()` is one clock read and no promise, so the
// ~11.5k pauses of a 10k walk cost about a millisecond; the checkpoint (and its
// yield) runs only when the 4 ms slice is spent. A budget without due() (the
// test doubles that count checkpoints) runs the walk straight through, as before.
async function buildTargetsAsync(options, workBudget) {
  const due = typeof workBudget?.due === "function" ? workBudget.due : null;
  const steps = targetsSteps(options);
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value;
    if (due && due()) await workBudget.checkpoint();
  }
}

// `report`, when given, is filled with what the grounded pilots still need, so a
// shortage no station can answer is visible rather than silently absent.
// b29 T2 item D follow-up: one body for both forms, as buildTargets. It pauses before
// each balance row, each target and each destination whose offers are drawn (the
// route search per destination is most of the step's 49-56 ms at 10k). Across a pause
// the rest of the server runs; this reads the stock balances once at the start (the
// sources) and the destinations from `targets`, a map built for this pass. An offer
// is still re-checked where it is used: reserveStock's pool.transfer fails when the
// stock has gone (FACTION_FREIGHT_RESERVATION_FAILED), as for every offer today.
function* opportunitySteps({ balances = null, targets, pool, access, catalog, routePlanner, nowMs, limit = 256, stockLimit = 32, report = null, earmarks = [], reportFailure, state = {}, canHaulRoute = null, requirements = [], factoryBatches = [], trace = null }) {
  const batchProtection = require("../../../_secondary/factoryBatchProtection").createFactoryBatchProtection({
    employerOf: employers.getEmployer,
  }).index(factoryBatches, requirements, trace);
  const working = require("../../../_secondary/workingMineralStock").buildWorkingNeeds(state.mineralReservePolicy, {
    requirements, factoryBatches, batchProtection, employer: employers.getEmployer, available: pool.available,
    inboundQuantity: (factionID, stationID, typeID) => targets.get(itemKey(factionID, stationID, typeID))?.inboundQuantity || 0,
  });
  const selectSources = require("../../../_secondary/freightSourceSelector").createFreightSourceSelector({
    catalog, routePlanner, canHaulRoute, isStationTransfer: require("./livingStationTransfer").isStationTransferSpec,
  });
  // Minerals refined for a factory request: dock:type -> (factory station -> units).
  const earmarked = new Map();
  for (const mark of earmarks) {
    const key = `${mark.dockStationID}:${mark.typeID}`;
    if (!earmarked.has(key)) earmarked.set(key, new Map());
    earmarked.get(key).set(mark.destStationID, (earmarked.get(key).get(mark.destStationID) || 0) + mark.quantity);
  }
  const sources = new Map();
  const losses = new Map(), permissions = new Map();
  // Capture the small lane table once, never once per destination or balance.
  const pickups = pool.planetary?.collectionSnapshot?.();
  for (const row of balances || pool.listBalances()) {
    yield;
    trace?.balance(row);
    const own = targets.get(itemKey(row.factionID, row.stationID, row.typeID));
    const keep = (own?.quantity || 0) + (batchProtection.get(itemKey(row.factionID, row.stationID, row.typeID)) || 0);
    const surplus = Math.max(0, row.available - keep);
    // Factory mineral bills can spend below working and strategic buffers.
    // Source bills, spare fits and the existing HQ shelf remain protected;
    // other inputs retain their legacy factory share.
    const reserve = own?.reserveQuantity || 0;
    const factorySurplus = Math.max(0, row.available - (keep - reserve + (own?.headquartersShelf || 0) +
      (require("../../../_secondary/mineralReserveConfig").MINERALS.some(mineral => mineral.typeID === Number(row.typeID))
        ? 0 : lendableStock.reserveFloor(reserve, lendableStock.REQUEST_CLASS.FACTORY))));
    const marks = earmarked.get(`${row.stationID}:${row.typeID}`);
    const ownRequests = Math.max(0, keep - reserve);
    const protectedRequests = ownRequests + (own?.headquartersShelf || 0);
    const protectedFreight = own?.workingReserve ? keep : protectedRequests;
    const headquartersSurplus = own?.workingReserve ? surplus : Number(row.typeID) === 34
      ? headquartersFreight.surplus(own, row.available, ownRequests) : 0;
    // MINING-REACH r2: a grounded or replacement fit may draw below the source's own shelf
    // target, down to its protected requests (lendable = available - protectedRequests, the
    // owner-approved fix for the seven grounded pilots). Only such destinations may take it.
    const replacementSurplus = Math.max(0, row.available - protectedRequests);
    if (surplus <= 0 && factorySurplus <= 0 && headquartersSurplus <= 0 && replacementSurplus <= 0 && !marks) continue;
    const id = `${row.factionID}:${row.typeID}`;
    if (!sources.has(id)) sources.set(id, []);
    sources.get(id).push({ ...row, surplus, factorySurplus, headquartersSurplus, replacementSurplus, marks,
      protectedRequests, protectedFreight });
  }
  trace?.holders(sources);
  if (report) {
    report.groundedRows = 0; report.groundedUnitsShort = 0; report.groundedRowsNoSource = 0;
    report.groundedRowsNoRoute = 0;
    for (const row of targets.values()) {
      if (!row.hasGrounded || !(row.shortfall > 0)) continue;
      report.groundedRows += 1;
      report.groundedUnitsShort += row.shortfall;
      const held = sources.get(`${row.factionID}:${row.typeID}`) || [];
      if (!held.some(source => source.stationID !== row.stationID &&
          (source.surplus > 0 || source.replacementSurplus > 0))) report.groundedRowsNoSource += 1;
    }
  }
  const destinations = [];
  for (const row of targets.values()) {
    yield;
    try {
      trace?.request(row);
      let destination = row;
      // Optional placement never enters the source's protected quantity. Offer
      // it only after this faction's working buffers and complete bills are covered.
      if (row.shortfall <= 0 && row.stockpileQuantity > row.reserveQuantity && !working.uncoveredFactions.has(row.factionID)) {
        const quantity = row.quantity - row.reserveQuantity + row.stockpileQuantity;
        destination = { ...row, quantity, shortfall: Math.max(0, quantity - row.available - row.inboundQuantity),
          hasStock: false, hasReplacement: false, hasGrounded: false, hasGroundedCapacity: false,
          stockOnly: false, factoryNeed: 0, headquartersShelfNeed: 0, stockpileTopup: true };
      }
      if (!(destination.shortfall > 0) || !sources.has(`${row.factionID}:${row.typeID}`)) continue;
      const key = `${row.factionID}:${row.stationID}`;
      if (!losses.has(key)) losses.set(key, pool.recentLosses(row.factionID, row.stationID, nowMs) / 24);
      destinations.push({ ...destination, lossRate: losses.get(key),
        workingMineralResupply: row.workingReserve && !destination.stockpileTopup });
    } catch (error) {
      failItem(state, "factionFreightPlanning", row, error, nowMs, reportFailure);
    }
  }
  // Fractional shortage makes a missing hull comparable with missing ammunition.
  // Losses per hour raise urgency inside each delivery class.
  for (const row of destinations) {
    row.priority = row.shortfall / row.quantity * (1 + row.lossRate) * (row.stockOnly ? STOCK_RANK_WEIGHT : 1) *
      (row.hasGroundedCapacity ? GROUNDED_CAPACITY_RANK_WEIGHT : row.hasGrounded ? GROUNDED_RANK_WEIGHT :
        row.factoryNeed > 0 && !row.stockOnly ? 100 : row.headquartersShelfNeed > 0 ? 50 : 1);
  }
  // Equipment enters before working buffers, then optional reserve top-ups.
  // Raw units cannot break a tie between different goods.
  destinations.sort(deliveryQueue.compareDestinations);
  const opportunities = [];
  // Two lanes, ordinary first. Ordinary stock production's requests (stockOnly)
  // used to compete for the same 256 slots as every default reserve target and
  // never reached them: a copied played world listed 256 opportunities, all
  // ordinary ore reserves, and none of the requests. They now have a bounded lane
  // of their own AFTER the ordinary one, so higher rows retain their offer slots.
  // Each lane guarantees equal shares to factions with actual legal offers.
  // The crew share below precedes ordinary resupply and reserve top-ups.
  const lanes = [
    { rows: destinations.filter(row => !row.stockOnly), cap: limit },
    { rows: destinations.filter(row => row.stockOnly), cap: stockLimit },
  ];
  const order = new WeakMap();
  const select = deliveryQueue.createFactionDeliveryQueue({ compare: (a, b) => order.get(a) - order.get(b) });
  for (const lane of lanes) {
  const factions = new Map();
  for (const [index, destination] of lane.rows.entries()) {
    if (!factions.has(destination.factionID)) factions.set(destination.factionID, []);
    factions.get(destination.factionID).push({ destination, index });
  }
  function* offers(rows) {
  for (const { destination, index } of rows) {
    yield deliveryQueue.PAUSE;
    try {
      const destinationStation = catalog.getStation(destination.stationID), good = logisticsGood(catalog, destination.typeID);
      const employer = employers.getEmployer(destination.corporationID);
      if (!destinationStation || !good) continue;
      let produced = false;
      // A real factory bill keeps its pre-policy borrowing rights. Ordinary
      // resupply and top-ups retain the source's working buffer. Owner, 22 Oct:
      // only a selected pirate reserve dock's missing Tritanium shelf may also
      // borrow below working supply, keeping the same source bills/fits/shelf.
      const factory = destination.factoryNeed > 0;
      const shelf = destination.headquartersShelfNeed > 0;
      // Factory earmarks may release reserve stock, but never source bills or
      // spare fits. A reserve earmark cannot bypass captured working protection.
      // A grounded or replacement destination is a real wait: it may lend below the source's
      // own shelf target, capped downstream by its own shortfall.
      const replacementLend = destination.hasGrounded === true || destination.hasReplacement === true;
      const lendable = source => Math.max(factory ? source.factorySurplus : source.surplus,
        shelf ? source.headquartersSurplus : 0,
        replacementLend ? source.replacementSurplus || 0 : 0,
        shelf && destination.reserveDockShelf
          ? Math.min(destination.headquartersShelfNeed, source.factorySurplus) : 0,
        factory || destination.reserveInputNeed > 0
          ? Math.min(Math.max(0, source.available - (factory ? source.protectedRequests : source.protectedFreight)),
            source.marks?.get(destination.stationID) || 0) : 0);
      const { candidates, routeMissing } = selectSources({
        sources: sources.get(`${destination.factionID}:${destination.typeID}`) || [],
        destinationStation, factionID: destination.factionID, lendable,
        authorize: source => {
          const sourceKey = `${source.factionID}:${source.stationID}`;
          if (!permissions.has(sourceKey)) permissions.set(sourceKey, access.authorizeTransport(employer, source.stationID));
          const planetID = permissions.get(sourceKey) ? null
            : pickups?.planetFor(source.factionID, source.stationID, source.typeID);
          return permissions.get(sourceKey) || planetID ? { planetID } : null;
        },
      });
      const reserveShelf = shelf && destination.reserveDockShelf && !factory;
      // Spare stock offered by the ordinary path covers the shelf first.
      let reserveShelfOffered = reserveShelf ? Math.min(destination.headquartersShelfNeed,
        candidates.reduce((sum, { source, quantity }) => sum +
          Math.min(quantity, Math.max(source.surplus, source.headquartersSurplus)), 0)) : 0;
      for (const [sourceIndex, { source, sourceStation, routeSpec, jumps, quantity: offeredQuantity, planetID }] of candidates.entries()) {
        // Bound offers using the new exception together, in the existing source
        // order. Ordinary surplus and real factory lending retain their paths.
        const ordinaryQuantity = reserveShelf
          ? Math.min(offeredQuantity, Math.max(source.surplus, source.headquartersSurplus)) : offeredQuantity;
        const borrowed = reserveShelf ? Math.min(offeredQuantity - ordinaryQuantity,
          Math.max(0, destination.headquartersShelfNeed - reserveShelfOffered)) : 0;
        const quantity = ordinaryQuantity + borrowed;
        if (!(quantity > 0)) continue;
        reserveShelfOffered += borrowed;
        const offer = { factionLogistics: true, factionID: destination.factionID,
          fetchWaitingPilots: destination.fetchWaitingPilots,
          corporationID: destination.corporationID, sourceStation, destinationStation, good, routeSpec, jumps,
          ...(planetID ? { planetaryCollection: { planetID } } : {}),
          sourceAvailable: quantity,
          // Factory need and any buffer remainder use finite source surplus;
          // optional stockpile placement is offered separately after working cover.
          destinationNeeded: factory || shelf
            ? headquartersFreight.cargoNeeded(destination, source.surplus)
            : destination.shortfall,
          sourceUnitPrice: Math.max(0.01, good.priceAnchor || 1),
          travelMinutes: routePlanner.getEstimatedTravelMinutes(jumps),
          score: destination.priority * 1000000 + Math.log1p(destination.shortfall),
          lossRate: destination.lossRate, priorityDemandUnits: destination.shortfall,
          priorityDemandKinds: ["outpost_supply"],
          priorityDemandClasses: [destination.moveupOnly ? "moveup" : destination.stockOnly ? "stock" : "replacement"],
          priorityDemandUnitsByClass: { [destination.moveupOnly ? "moveup" : "replacement"]: destination.shortfall },
          replacementPriorityUnits: destination.stockOnly || destination.moveupOnly ? 0 : destination.shortfall,
          stockOnly: destination.stockOnly === true,
          factoryInputNeeded: destination.factoryNeed,
          remainderClass: deliveryQueue.deliveryClass({ ...destination, factoryNeed: 0,
            hasStock: false, hasReplacement: destination.hasResupply === true }),
          reserveTopup: destination.stockpileTopup || !destination.workingMineralResupply &&
            !destination.hasReplacement && !destination.hasStock && destination.reserveQuantity > 0 && !shelf,
          workingMineralResupply: destination.workingMineralResupply === true,
          deliveryClass: deliveryQueue.deliveryClass(destination),
        };
        order.set(offer, index * MAX_SOURCES + sourceIndex);
        produced = true;
        yield offer;
      }
      // Stock exists but no legal path carries it: say so, as the faction's own
      // planner cannot route it and nothing else will.
      if (routeMissing && !produced) trace?.rejected(destination);
      if (report && destination.hasGrounded && routeMissing && !produced) report.groundedRowsNoRoute += 1;
    } catch (error) {
      failItem(state, "factionFreightPlanning", destination, error, nowMs, reportFailure);
    }
  }
  }
  opportunities.push(...(yield* select.steps(new Map([...factions].map(([id, rows]) => [id, offers(rows)])), lane.cap)));
  }
  return opportunities;
}

// The one-shot form (tests, any caller outside the pulse): never yields.
function buildOpportunities(options) {
  const steps = opportunitySteps(options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// The pulse form: pauses on the pulse budget's due() like buildTargetsAsync.
async function buildOpportunitiesAsync(options, workBudget) {
  const due = typeof workBudget?.due === "function" ? workBudget.due : null;
  const steps = opportunitySteps(options);
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value;
    if (due && due()) await workBudget.checkpoint();
  }
}

function prepareMiningDeposits(state, livingState) {
  for (const deposit of Object.values(state.miningDeposits || {})) {
    if (deposit.status !== "pending" || deposit.creditedTypeIDs?.length) continue;
    const corporationID = deposit.corporationID || livingState.flights?.[deposit.assignedFlightID]?.homeCorporationID;
    if (!employers.getEmployer(corporationID)) continue;
    deposit.corporationID = corporationID;
    deposit.creditRawOre = true;
  }
}

// Thrown by a staged settlement step whose save is not yet journaled.
const PARKED = Object.freeze({ parked: true });

function createFactionLogistics(services) {
  const { catalog, routePlanner, getLedger, getState, persist, markJob, markFlight,
    getDockedStationID, getFlightLogisticsProfile, assignRoute, startReposition,
    completeJob, allocateJobID, getMaxActiveJobs, getMaxJobsPerPulse, requirements,
    allowsRoute = () => true, resolveFit = resolveDeploymentFit } = services;
  const trace = services.trace || require("../../../_secondary/logisticsTrace").createLogisticsTrace({
    write: line => require("../../../utils/logger").info(line),
  });
  function checkpoint(job, nowMs) {
    markJob(job);
    // b25: a fence that only timed out (the save is still queued and lands later) throws a
    // pending-typed error. failItem skips it, so the item is retried on the next pass and is
    // not logged as STALLED (R3 arm 1, 15 Nov: LEF-000748 on a disk stall). A real failure
    // still throws FACTION_FREIGHT_CHECKPOINT_FAILED.
    // #430: being resumable this way, it waits from the shared 250 ms tick budget (boundedWait),
    // not 5 s (owner b29: a 5 s freeze, then two more behind it). Rollback: EVEJS_ECONOMY_BOUNDED_FENCE=0.
    if (typeof services.checkpointOrThrow === "function") {
      services.checkpointOrThrow(nowMs, { durable: true, boundedWait: true, caller: "economy.faction-freight" },
        "FACTION_FREIGHT_CHECKPOINT_FAILED");
      return;
    }
    if (!persist(nowMs, { durable: true })) throw new Error("FACTION_FREIGHT_CHECKPOINT_FAILED");
  }
  function transferDetails(job) {
    return { corporationID: job.corporationID, stationID: job.sourceStationID,
      destinationStationID: job.destinationStationID, token: job.jobID,
      items: [{ typeID: job.typeID, quantity: job.quantity }], authority: "outpost-logistics",
      ...(job.miningDropoff ? { dropoffCorporationID: job.dropoffCorporationID } : {}),
      ...(job.planetaryCollection ? { planetaryCollection: job.planetaryCollection } : {}),
      ...(job.planetaryPickup ? { planetID: job.planetID } : {}) };
  }
  function reserveStock(job, nowMs) {
    const pool = getLedger().factionResources;
    const result = (job.planetaryPickup ? pool.haulPlanetary : job.miningDropoff ? pool.haulMiningOre : pool.transfer)({ ...transferDetails(job), nowMs });
    if (!result.success || result.status !== "in-transit") throw new Error("FACTION_FREIGHT_RESERVATION_FAILED");
  }
  function reserve(job, flight, nowMs, save = checkpoint) {
    reserveStock(job, nowMs);
    recordReservation(job, flight, nowMs, save);
  }
  function recordReservation(job, flight, nowMs, save) {
    // #260: a planet trip reserves on its return at the destination itself.
    job.status = job.planetTrip ? "delivery_pending" : "in_transit";
    job.sourceReservationStatus = "applied";
    job.reservedAtMs ||= nowMs;
    job.lastUpdatedAtMs = nowMs;
    // The refined units left the dock: spend the earmark now. A reservation that threw
    // (stock gone, base revoked) leaves the units at the dock, so it leaves the earmark too.
    if (!job.miningDropoff) refineEarmarks.consume(getState(), job.sourceStationID, job.destinationStationID, job.typeID, job.quantity);
    if (flight) {
      flight.freightJobID = job.jobID;
      if (flight.phase === "docked") flight.nextTransitionAtMs = Math.min(Number(flight.nextTransitionAtMs) || nowMs + 5000, nowMs + 5000);
      markFlight(flight);
    }
    save(job, nowMs);
  }
  // #272: the dispatch twin of reconcileStaged. The new job's receipt and its
  // stock reservation are each a queued save, and this pass (already async,
  // yielding between flights) waits for each to be journaled before the next
  // step: receipt before stock, stock before the job is marked in transit.
  // The hauler leaves no later than with the synchronous fences (the disk
  // time is the same; the game thread is free meanwhile). A save not journaled
  // within maxWaitMs leaves the job "reserving", which reconcile already
  // resumes (the transfer replays by token), so nothing is lost or doubled.
  async function waitJournaled(isDone, options) {
    const maxWaitMs = options.maxWaitMs ?? 30_000, pollMs = options.pollMs ?? 20;
    const clock = options.clock || Date.now, started = clock();
    while (!isDone()) {
      if (clock() - started >= maxWaitMs) { dispatchWork.timedOut++; return false; }
      dispatchWork.waits++;
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    return true;
  }
  function stageJob(job, nowMs) {
    markJob(job);
    const staged = services.stagePersist(nowMs);
    if (staged?.success !== true && staged?.pending !== true) throw new Error("FACTION_FREIGHT_CHECKPOINT_FAILED");
    return staged;
  }
  async function reserveStaged(job, flight, nowMs, options = {}) {
    const ledger = getLedger(), state = getState();
    const receipt = stageJob(job, nowMs);
    if (!await waitJournaled(() => services.isStaged(receipt), options)) return false;
    // A tick ran while waiting: only the same, still unreserved job goes on.
    if (state.jobs?.[job.jobID] !== job || job.status !== "reserving") return false;
    const { staged } = ledger.stageFences(() => reserveStock(job, nowMs));
    if (!await waitJournaled(() => ledger.isStockStagedDurable(staged), options)) return false;
    if (state.jobs?.[job.jobID] !== job || job.status !== "reserving") return false;
    // Recorded last; later acts (the departure) are this table's later saves.
    recordReservation(job, flight, nowMs, () => { stageJob(job, nowMs); });
    dispatchWork.staged++;
    return true;
  }
  const dispatchWork = { staged: 0, waits: 0, timedOut: 0 };
  function dispatchStaged() {
    return typeof services.stagePersist === "function" && typeof services.isStaged === "function" &&
      services.stagingEnabled?.() === true && typeof getLedger().stageFences === "function";
  }
  const recoverCarriers = require("../../../_secondary/factionFreightCarrierRecovery").createCarrierRecovery({
    getState, getPool: () => getLedger().factionResources, hasCarrier: hasCargoHauler,
    checkpoint, completeJob,
    reportFailure: (job, error, nowMs) => failItem(getState(), "freightCarrierRecovery", job, error, nowMs, services.reportFailure),
  });
  const freightRecovery = require("../../../_secondary/capsuleerRecovery/freightRecovery").createFreightRecovery({
    job: id => getState().jobs[id], pool: () => getLedger().factionResources,
    persist: job => checkpoint(job, job.lastUpdatedAtMs),
  });
  const waitWork = require("../../../_secondary/haulerWaitWork");
  const waitRelease = waitWork.createWaitRelease({ job: flight => getState().jobs[flight?.freightJobID],
    checkpoint, mark: markFlight,
    closePickup: (flight, nowMs) => services.closeReposition?.(flight, "abandoned", "home-work-available", nowMs),
    complete: (job, flight, nowMs) => {
      completeJob(job, flight, "cancelled", nowMs, { reason: "home-work-available" });
      job.factionSettledAtMs = nowMs;
      getState().metrics.jobsCancelled = Number(getState().metrics.jobsCancelled || 0) + 1;
    },
  });
  function releaseWait(flight, nowMs, savedJob = null) {
    const job = savedJob || getState().jobs[flight?.freightJobID];
    if (job && (!job.factionLogistics || job.estateDelivery)) return false;
    waitRelease.prepare(flight, nowMs, job);
    if (job && job.sourceReservationStatus === "applied") {
      const result = getLedger().factionResources.cancelTransfer({ ...transferDetails(job), nowMs });
      if (!result.success) throw Error(result.errorMsg || "HOME_WORK_CANCELLATION_FAILED");
    }
    waitRelease.finish(flight, job, nowMs);
    return true;
  }
  // #272: the settlement steps of one job. Synchronous by default (each
  // checkpoint durable before the next step, as always). Staged (see
  // reconcileStaged) each step's save is queued instead, and a job whose save
  // is not yet in the journal parks there and resumes from that step later.
  const syncSteps = {
    before: (job, nowMs) => checkpoint(job, nowMs),
    settle: (job, delivered, nowMs) => {
      const result = getLedger().factionResources.settleTransfer({ ...transferDetails(job), delivered, nowMs });
      if (!result.success) throw new Error(result.errorMsg || "FACTION_FREIGHT_SETTLEMENT_FAILED");
      return delivered;
    },
    after: (job, nowMs) => checkpoint(job, nowMs),
  };
  // b29 T2 item D step 3 (d): one body for both forms. It pauses before each job;
  // reconcile runs it straight through, reconcileAsync gives the event loop a turn when
  // the pulse budget is spent (due()). A job replaced or removed during a pause is
  // skipped (the next pulse reads it again); everything else is read at the job's turn.
  function* reconcileSteps(livingState, nowMs, steps = syncSteps) {
    const state = getState(), pool = getLedger().factionResources;
    for (const [jobKey, job] of Object.entries(state.jobs || {})) {
      yield;
      if (state.jobs?.[jobKey] !== job) continue;
      try {
        if (!job.factionLogistics || job.factionSettledAtMs) continue;
        if (steps.only && !steps.only.has(job.jobID)) continue;
        const flight = livingState.flights?.[job.assignedFlightID];
        if (job.homeWorkReleaseAtMs) { releaseWait(flight, nowMs, job); continue; }
        // Before pickup the goods still belong to the planet. A lost or held
        // crew cannot collect them on paper. An already committed reservation
        // instead follows normal custody settlement, including a lost reply.
        if (job.planetTrip && job.sourceReservationStatus !== "applied" &&
            (!hasCargoHauler(flight, livingState) || !planetTrip.hasWorkingCrew(flight, livingState)) &&
            !pool.getOperation(job.corporationID, job.jobID)) {
          completeJob(job, flight, "cancelled", nowMs, { reason: "PI_TRIP_CREW_UNAVAILABLE" });
          job.factionSettledAtMs = nowMs;
          checkpoint(job, nowMs);
          continue;
        }
        // #260: a timed planet trip continues only once the hauler is back.
        if (job.planetTrip && !planetTrip.arrive(job, { pool, nowMs, checkpoint, flight })) continue;
        if (job.status === "reserving") {
          checkpoint(job, nowMs);
          try { reserve(job, flight, nowMs); } catch (error) {
            if (!["FACTION_STOCK_UNAVAILABLE", "FACTION_BASE_UNAUTHORIZED"].includes(error.message)) throw error;
            // A reservation which committed before a reply was lost stays in custody.
            if (pool.getOperation(job.corporationID, job.jobID)) throw error;
            completeJob(job, flight, "cancelled", nowMs, { reason: error.message });
            job.factionSettledAtMs = nowMs;
            checkpoint(job, nowMs);
            continue;
          }
        }
        if (job.carrierCargoByActorID) {
          freightRecovery.faction(job, nowMs);
          if (job.status === "return_pending") {
            freightRecovery.returned(job); job.factionSettledAtMs = nowMs; checkpoint(job, nowMs); continue;
          }
          if (job.status === "delivery_pending") {
            const quantity = freightRecovery.quantity(job);
            completeJob(job, flight, "delivered", nowMs, { stationID: job.destinationStationID, quantity, typeID: job.typeID });
            state.metrics.jobsDelivered = Number(state.metrics.jobsDelivered || 0) + 1;
            state.metrics.unitsDelivered = Number(state.metrics.unitsDelivered || 0) + quantity;
            job.deliveredQuantity = quantity; job.factionSettledAtMs = nowMs; checkpoint(job, nowMs); continue;
          }
          if (job.status === "lost") { job.factionSettledAtMs = nowMs; checkpoint(job, nowMs); }
          continue;
        }
        if (!["delivery_pending", "lost", "cancelled"].includes(job.status)) continue;
        // Arrival is owned by the existing freight journey. Persist its receipt
        // before committing destination stock, including on an ambiguous retry.
        steps.before(job, nowMs);
        const delivered = steps.settle(job, job.status === "delivery_pending", nowMs);
        if (delivered) {
          completeJob(job, flight, "delivered", nowMs, { stationID: job.destinationStationID, quantity: job.quantity, typeID: job.typeID });
          state.metrics.jobsDelivered = Number(state.metrics.jobsDelivered || 0) + 1;
          state.metrics.unitsDelivered = Number(state.metrics.unitsDelivered || 0) + job.quantity;
        }
        job.factionSettledAtMs = nowMs;
        steps.after(job, nowMs);

      } catch (error) {
        if (error === PARKED) continue;
        failItem(state, "freightSettlement", job, error, nowMs, services.reportFailure);
      }
    }
  }
  // Staged records outlive one pulse: a job parked on a save that a later pulse
  // finds journaled resumes past it without writing again (a retry never
  // re-dirties its own save), and a stock settlement is never applied twice.
  const stagedBefore = new Map(), stagedSettle = new Map();
  function stagedSteps(posts) {
    const ledger = getLedger();
    return {
      parked: new Set(),
      before(job, nowMs) {
        const fingerprint = JSON.stringify(job), saved = stagedBefore.get(job.jobID);
        if (saved && saved.fingerprint === fingerprint) {
          if (services.isStaged(saved.staged)) return;
          this.parked.add(job.jobID); throw PARKED;
        }
        markJob(job);
        const staged = services.stagePersist(nowMs);
        if (staged?.success !== true && staged?.pending !== true) throw new Error("FACTION_FREIGHT_CHECKPOINT_FAILED");
        stagedBefore.set(job.jobID, { fingerprint, staged });
        if (staged.success !== true) { this.parked.add(job.jobID); throw PARKED; }
      },
      settle(job, delivered, nowMs) {
        let saved = stagedSettle.get(job.jobID);
        if (!saved) {
          const { value, staged } = ledger.stageFences(() => syncSteps.settle(job, delivered, nowMs));
          saved = { delivered: value, staged };
          stagedSettle.set(job.jobID, saved);
        }
        // Completion is recorded only once the stock it reports is durable.
        if (!ledger.isStockStagedDurable(saved.staged)) { this.parked.add(job.jobID); throw PARKED; }
        return saved.delivered;
      },
      after(job, nowMs) {
        stagedBefore.delete(job.jobID); stagedSettle.delete(job.jobID);
        markJob(job);
        const staged = services.stagePersist(nowMs);
        if (staged?.success !== true && staged?.pending !== true) throw new Error("FACTION_FREIGHT_CHECKPOINT_FAILED");
        posts.push(staged);
      },
    };
  }
  function pendingStaged(ids, posts) {
    const ledger = getLedger();
    return posts.some(staged => !services.isStaged(staged)) || [...ids].some(id =>
      stagedBefore.has(id) && !services.isStaged(stagedBefore.get(id).staged) ||
      stagedSettle.has(id) && !ledger.isStockStagedDurable(stagedSettle.get(id).staged));
  }
  function reconcile(livingState, nowMs, steps = syncSteps) {
    const run = reconcileSteps(livingState, nowMs, steps);
    while (!run.next().done);
  }
  async function reconcileAsync(livingState, nowMs, steps, workBudget) {
    const due = typeof workBudget?.due === "function" ? workBudget.due : null;
    const run = reconcileSteps(livingState, nowMs, steps);
    while (!run.next().done) if (due && due()) await workBudget.checkpoint();
  }
  // #272: settlement off the tick thread. Each round settles every job whose
  // saves are already journaled and parks the rest; the pass then yields to the
  // event loop until the persistence worker has journaled what it staged, and
  // resumes only the parked jobs. Nothing reconciles the worker on this thread.
  // A store without the queue switch or epoch API runs the synchronous pass.
  async function reconcileStaged(livingState, nowMs, options = {}) {
    if (typeof services.stagePersist !== "function" || typeof services.isStaged !== "function" ||
        services.stagingEnabled?.() !== true || typeof getLedger().stageFences !== "function") {
      return reconcileAsync(livingState, nowMs, syncSteps, options.workBudget);
    }
    const maxWaitMs = options.maxWaitMs ?? 30_000, pollMs = options.pollMs ?? 20;
    const clock = options.clock || Date.now, started = clock();
    const posts = [];
    let only = null;
    for (;;) {
      const steps = stagedSteps(posts);
      steps.only = only;
      await reconcileAsync(livingState, nowMs, steps, options.workBudget);
      work.rounds++; work.parked += steps.parked.size;
      if (!steps.parked.size && !pendingStaged([], posts)) return;
      while (pendingStaged(steps.parked, posts)) {
        if (clock() - started >= maxWaitMs) {
          // Still staged and queued; the next pulse resumes the parked jobs.
          work.timedOut++;
          return;
        }
        work.waits++;
        // Waiting on the persistence worker is not game-thread work: tell the budget, so the
        // stage's slice reads its own work only (before, the waits counted as one slice).
        const sleep = () => new Promise(resolve => setTimeout(resolve, pollMs));
        await (options.workBudget?.waitFor ? options.workBudget.waitFor("freight-recovery-staged", sleep) : sleep());
      }
      if (!steps.parked.size) return;
      only = steps.parked;
    }
  }
  const work = { rounds: 0, parked: 0, waits: 0, timedOut: 0 };
  async function plan(livingState, nowMs, workBudget) {
    const state = getState(), ledger = getLedger(), pool = ledger.factionResources, access = ledger.factionAccess;
    if (!access.active()) return 0;
    const staged = dispatchStaged();
    const escorts = require("../../../_secondary/shipmentEscort");
    const profileForFlight = flight => services.getFactionFreightProfile
      ? services.getFactionFreightProfile(flight, livingState) : getFlightLogisticsProfile(flight);
    const flights = Object.values(livingState.flights || {}).filter(flight => ["hauler", "convoy"].includes(flight.family))
      .sort((a, b) => String(a.flightID).localeCompare(String(b.flightID)));
    let capacity = getMaxActiveJobs() - Object.values(state.jobs || {}).filter(job => ACTIVE.has(job.status)).length;
    if (capacity <= 0 && !flights.some(flight => flight.shipmentEscort && !flight.shipmentEscort.departed)) return 0;
    // b29 T2 item D (measure only): each planning step gets its own work-budget bucket
    // ("factionFreightPlanning.<step>"), so the pulse telemetry names the step behind the
    // 312-420 ms slice. No yield is added: the steps still run in one unbroken slice.
    // b29 T2 item D step 3 (a): a step boundary is a pause too, so two short steps in a row
    // are not one long slice. due() gates it: no checkpoint unless the slice is spent.
    const due = typeof workBudget?.due === "function" ? workBudget.due : null;
    const pause = async () => { if (due && due()) await workBudget.checkpoint(); };
    const step = async (name, run) => {
      const result = await (workBudget?.runStage ? workBudget.runStage(`factionFreightPlanning.${name}`, run) : run());
      await pause();
      return result;
    };
    const planningAccess = access.planningSnapshot?.() || access;
    const requestRows = await step("requirements", () => requirements());
    const targets = await step("targets", () => buildTargetsAsync({ state, livingState, pool, access: planningAccess, catalog,
      requirements: requestRows, resolveFit, reportFailure: services.reportFailure, nowMs }, workBudget));
    services.onResidentReserves?.(residentReserves(targets));
    const earmarks = refineEarmarks.list(state);
    const report = {};
    const round = trace.beginRound();
    // Keep observers at the service boundary so dispatch can evolve independently.
    const routePlanner = round ? round.planner(services.routePlanner) : services.routePlanner;
    const checkRoute = services.allowsRoute || (() => true);
    const allowsRoute = round ? (...args) => {
      const allowed = checkRoute(...args);
      if (!allowed) round.refusedRoute(args[2]);
      return allowed;
    } : checkRoute;
    const balances = pool.listBalances();
    const opportunities = await step("opportunities", () => buildOpportunitiesAsync({ balances, targets, pool, access: planningAccess, catalog,
      routePlanner, nowMs, report, earmarks, state,
      requirements: requestRows, factoryBatches: services.factoryBatches?.() || [], trace: round,
      canHaulRoute: services.buildSourceReach?.(livingState, territories.forAudit(livingState.corporateTerritories, { snapshot: true })),
      reportFailure: services.reportFailure }, workBudget));
    if (pool.listMiningDropoffs) opportunities.push(...await step("dropoffs", () => require("../../../_secondary/miningDropoffFreight").opportunities({
      pool, access: planningAccess, catalog, routePlanner, requirements: requestRows, state,
      stationTransfer: require("./livingStationTransfer"),
      reprocessing: services.reprocessing?.(), efficiency: services.efficiency || (() => 0.5),
      reportFailure: services.reportFailure || ((stage, item, error) => failItem(state, stage, item, error, nowMs)),
    })));
    // B2 (owner 29 Nov): sale-eligible faction stock at a non-main station rides a real hauler job to the system's main
    // station. Its own switch; offers go last (class reserve) and are bounded (sideSurplusFreight.js).
    if (services.sideSurplus?.enabled?.()) opportunities.push(...await step("sideSurplus", () => require("../../../_secondary/factionMarkets/sideSurplusFreight").opportunities({
      state, pool, access: planningAccess, catalog, routePlanner, balances, targets, requirements: requestRows, earmarks, nowMs,
      factoryBatches: services.factoryBatches?.() || [], categories: services.sideSurplus.categories(),
      canHaulRoute: services.buildSourceReach?.(livingState, territories.forAudit(livingState.corporateTerritories, { snapshot: true })),
      employers, mainStation: services.sideSurplus.mainStation || require("../../../_secondary/factionMarkets/mainStation"),
      // MARKETS LANE D: sell-point destinations (sellPoints.js), only while its own switch is on.
      ...(services.sideSurplus.sellPoints ? { sellPoints: services.sideSurplus.sellPoints } : {}),
      isStationTransferSpec: require("./livingStationTransfer").isStationTransferSpec,
      classify: require("../../../_secondary/factionMarkets").classify,
      readyMineralStock: require("../../../_secondary/factionMarkets/eligibility").readyMineralStock,
      createBatchProtection: require("../../../_secondary/factoryBatchProtection").createFactoryBatchProtection,
      reportFailure: services.reportFailure || ((stage, item, error) => failItem(state, stage, item, error, nowMs)),
      log: require("../../../utils/logger") })));
    // #260: goods on a PI operator's planet, collected only by a real hauler.
    const planetTrips = [];
    if (pool.listPlanetaryHoldings) opportunities.push(...await step("planetary", () => require("../../../_secondary/planetaryOperators/freight").opportunities({
      pool, access: planningAccess, catalog, routePlanner, requirements: requestRows, state, livingState, trips: planetTrips,
      pickupTargets: flights.filter(flight => flight.shipmentEscort?.pickupStationID &&
        flight.shipmentEscort.factionLogistics !== false && escorts.awaitingPickup(flight, getDockedStationID(flight)))
        .map(flight => ({ factionID: employers.getEmployer(flight.homeCorporationID)?.factionID,
          stationID: flight.shipmentEscort.pickupStationID, typeID: flight.shipmentEscort.hintedTypeID,
          destinationStationID: flight.shipmentEscort.hintedDestinationStationID })),
      isStationTransfer: require("./livingStationTransfer").isStationTransferSpec,
      reportFailure: services.reportFailure || ((stage, item, error) => failItem(state, stage, item, error, nowMs)),
    })));
    round?.index(opportunities);
    if (state.metrics) {
      state.metrics.groundedSupplyRows = report.groundedRows || 0;
      state.metrics.groundedSupplyUnitsShort = report.groundedUnitsShort || 0;
      state.metrics.groundedSupplyRowsNoSource = report.groundedRowsNoSource || 0;
      state.metrics.groundedSupplyRowsNoRoute = report.groundedRowsNoRoute || 0;
    }
    let assigned = 0, unassignable = 0;
    const dispatch = createFreightDispatchOrder({ opportunities }), homeOnly = new Set();
    const homePlan = territories.forAudit(livingState.corporateTerritories, { snapshot: true });
    const homeSpace = require("./livingTerritorialPopulation").freightScope(livingState, null, homePlan);
    await step("waitRelease", () => { for (const flight of flights) {
      if (!flight.shipmentEscort || flight.shipmentEscort.departed || flight.shipmentEscort.returning) continue;
      try {
        const stationID = getDockedStationID(flight), domestic = route => homeSpace.domestic(flight, route);
        if (!waitWork.unstartedHomeWait(flight, stationID, domestic) || flight.retirementOperationID ||
            !hasCargoHauler(flight, livingState) || !planetTrip.hasWorkingCrew(flight, livingState)) continue;
        const owner = employers.getEmployer(flight.homeCorporationID);
        if (!owner) continue;
        const profile = { ...profileForFlight(flight), allowsDomesticRoute: domestic };
        const work = dispatch.classes.some(importance => waitWork.homeWork({ flight, stationID, profile, planner: routePlanner, domestic,
          rows: dispatch.offers(owner.factionID, importance).filter(row => allowsRoute(livingState, flight, row.routeSpec, null, homePlan)) })) ||
          planetTrips.some(trip => trip.factionID === owner.factionID && trip.sourceStation.stationID === stationID &&
            planetTrip.tripQuantity(trip, profile) > 0);
        if (work && releaseWait(flight, nowMs)) homeOnly.add(flight.flightID);
      } catch (error) { failItem(state, "freightWaitRelease", flight, error, nowMs, services.reportFailure); }
    } });
    capacity = getMaxActiveJobs() - Object.values(state.jobs || {}).filter(job => ACTIVE.has(job.status)).length;
    const limit = Math.min(capacity, getMaxJobsPerPulse()), used = new Set();
    const sharePolicy = require("../../../_secondary/factoryInputFreightShare");
    const shareOptions = { flights, employerOf: employers.getEmployer, hasCarrier: flight => hasCargoHauler(flight, livingState),
      limit };
    const share = sharePolicy.createFactoryInputFreightShare({ ...shareOptions,
      remainingSlots: () => limit - assigned, trace: round });
    const forecastShare = sharePolicy.createFactoryInputFreightShare(shareOptions);
    const pickupRoutePlan = territories.forAudit(livingState.corporateTerritories, { snapshot: true });
    const pickupLoads = await step("pickupLoads", () => require("../../../_secondary/freightPickupLoads").createFreightPickupLoads({
      opportunities, livingState, flights, deferForecast: true, routePlanner, employerOf: employers.getEmployer, hasCargoHauler,
      getDockedStationID, getFlightLogisticsProfile: profileForFlight,
      allowsRoute: (flight, spec) => allowsRoute(livingState, flight, spec, null, pickupRoutePlan),
      selectLoad: (flight, rows, choose) => forecastShare.choose(flight, rows, choose),
      loadSelected: forecastShare.assigned,
      observe: round?.observe,
      reportFailure: (flight, error) => failItem(state, "factionFreightPlanning", flight, error, nowMs, services.reportFailure),
    }));
    // Importance is global across factions. The old crew/offer order remains
    // inside each class; lower work can use only slots left by every higher one.
    // Forecast only this class, so a later buffer cannot hide a factory's stock.
    for (const importance of dispatch.classes) {
    if (assigned >= limit) break;
    // Step 3 (b): the dispatch loop paused only for a flight with offers; a long run of
    // flights without any (and each class's planet trips and forecast) never yielded.
    await pause();
    if (planetTrips.length) assigned += planetTrip.start({ trips: planetTrips.filter(trip => dispatchClass(trip) === importance),
      livingState, flights, state, nowMs, limit: limit - assigned,
      employerOf: employers.getEmployer, hasCargoHauler, getDockedStationID,
      getFlightLogisticsProfile: profileForFlight, allocateJobID, checkpoint, markFlight,
      reportFailure: (stage, item, error) => failItem(state, stage, item, error, nowMs, services.reportFailure) });
    pickupLoads.forecast(offer => dispatchClass(offer) === importance);
    for (const flight of flights) {
      await pause();
      // R9 MUST 1: after a pause, a flight removed or replaced meanwhile is skipped; its phase,
      // freightJobID, retirement and the pass's `used` set are read live below, so a flight
      // dispatched elsewhere during the pause is not promised a second job.
      if (livingState.flights?.[flight.flightID] !== flight) continue;
      try {
        if (assigned >= limit) break;
        if (!["hauler", "convoy"].includes(flight.family) || flight.retirementOperationID ||
            flight.phase !== "docked" || flight.freightJobID || flight.soloSplitHeld ||
             flight.shipmentEscort && !escorts.awaitingPickup(flight, getDockedStationID(flight)) || flight.freightReposition || used.has(flight.flightID)) continue;
        if (!hasCargoHauler(flight, livingState)) { if (importance === dispatch.classes[0]) unassignable++; continue; }
        const employer = employers.getEmployer(flight.homeCorporationID);
        if (!employer) continue;
        const forecast = row => pickupLoads.remaining.get(row) || row;
        if (flight.shipmentEscort?.pickupStationID && flight.shipmentEscort.factionLogistics === false) continue;
        const offers = dispatch.offers(employer.factionID, importance, forecast).filter(row => escorts.pickupOffer(flight, row));
        if (!offers.length) continue;
        if (workBudget) await workBudget.checkpoint();
        // A flight's candidate filtering is synchronous. Rebuild this view after
        // each yield so changed bases and revoked hosting are visible immediately.
        const routePlan = territories.forAudit(livingState.corporateTerritories, { snapshot: true });
        const space = require("./livingTerritorialPopulation").freightScope(livingState, null, routePlan);
        let eligible = offers.filter(row => allowsRoute(livingState, flight, row.routeSpec, null, routePlan));
        if (homeOnly.has(flight.flightID)) eligible = waitWork.homeOffers(eligible, route => space.domestic(flight, route));
        const stationID = getDockedStationID(flight);
        const profile = { ...profileForFlight(flight), allowsDomesticRoute: spec => space.domestic(flight, spec) };
        const loadedRows = rows => rows.filter(row => dispatchClass(row) === importance);
        const pickupRows = rows => rows.filter(row => dispatchClass(forecast(row)) === importance);
        const work = share.choose(flight, eligible, rows => {
          const load = routePlanner.chooseForFlight(flight, stationID, loadedRows(rows), profile);
          if (load) return { candidate: load };
          pickupLoads.release(flight);
          let reposition = !flight.shipmentEscort && routePlanner.chooseRepositionForFlight(flight, stationID, pickupRows(rows), profile, { pickupLoads: pickupLoads.remaining });
          if (reposition && homeOnly.has(flight.flightID) && !space.domestic(flight, reposition.repositionRouteSpec)) reposition = null;
          return reposition ? { reposition } : null;
        }) || {};
        let candidate = work.candidate;
        if (!candidate) {
          pickupLoads.release(flight);
          const reposition = work.reposition;
          if (reposition && startReposition(flight, reposition, nowMs)) {
            round?.assigned(flight, reposition, pickupLoads.remaining);
            pickupLoads.reserve(flight, reposition);
            share.assigned(flight, reposition);
            used.add(flight.flightID);
            assigned++;
            continue;
          }
          // A preferred empty pickup which cannot start must not leave a crew
          // idle beside a normal load. The native start gate still owns refusal.
          candidate = routePlanner.chooseForFlight(flight, stationID, loadedRows(eligible), profile);
          if (!candidate) {
            if (reposition && sharePolicy.isFactoryInput(reposition)) {
              const fallback = routePlanner.chooseRepositionForFlight(flight, stationID,
                pickupRows(eligible).filter(row => !sharePolicy.isFactoryInput(forecast(row))), profile, { pickupLoads: pickupLoads.remaining });
              if (fallback && startReposition(flight, fallback, nowMs)) {
                round?.assigned(flight, fallback, pickupLoads.remaining);
                pickupLoads.reserve(flight, fallback); share.assigned(flight, fallback); assigned++;
                used.add(flight.flightID);
              }
            }
            continue;
          }
        }
        if (!assignRoute(flight, candidate.routeSpec, nowMs)) {
          if (!sharePolicy.isFactoryInput(candidate)) continue;
          candidate = routePlanner.chooseForFlight(flight, stationID,
            loadedRows(eligible).filter(row => !sharePolicy.isFactoryInput(row)), profile);
          if (!candidate || !assignRoute(flight, candidate.routeSpec, nowMs)) continue;
        }
        const job = { jobID: allocateJobID(), kind: "outpost_freight", factionLogistics: true, carrierRuleVersion: 1,
          fetchWaitingPilots: candidate.fetchWaitingPilots,
          ...(candidate.miningDropoff ? { miningDropoff: true, dropoffCorporationID: candidate.dropoffCorporationID } : {}),
          ...(candidate.planetaryPickup ? { planetaryPickup: true, planetID: candidate.planetID } : {}),
          ...(candidate.planetaryCollection ? { planetaryCollection: candidate.planetaryCollection } : {}),
          ...(candidate.sideSurplus ? { sideSurplus: true } : {}),
          factionID: employer.factionID, corporationID: candidate.corporationID,
          status: "reserving", assignedFlightID: flight.flightID,
          sourceStationID: candidate.sourceStation.stationID, destinationStationID: candidate.destinationStation.stationID,
          typeID: candidate.good.typeID, typeName: candidate.good.name, quantity: candidate.quantity,
          cargoVolume: candidate.cargoVolume, cargoCapacityM3: candidate.capacityM3,
          cargoBays: candidate.cargoBays,
          capacityUtilization: candidate.capacityUtilization, logisticsClass: candidate.logisticsProfile.logisticsClass,
          routeID: candidate.routeSpec.routeID, routeSpec: candidate.routeSpec, dynamicRoute: true,
          jumps: candidate.jumps, riskBand: candidate.riskBand, estimatedTravelMinutes: candidate.travelMinutes,
          priorityDemandClasses: [importance === "moveup" ? "moveup" : candidate.stockOnly ? "stock" : "replacement"],
          replacementPriorityUnits: importance === "moveup" || candidate.stockOnly ? 0 : candidate.quantity,
          priorityDemandUnitsByClass: { [importance === "moveup" ? "moveup" : candidate.stockOnly ? "stock" : "replacement"]: candidate.quantity },
          createdAtMs: nowMs, lastUpdatedAtMs: nowMs, sourceReservationStatus: "pending",
          purchaseValue: 0, estimatedValue: candidate.good.priceAnchor * candidate.quantity };
        state.jobs[job.jobID] = job;
        if (job.sideSurplus) require("../../../utils/logger").info(`[MarketSideSurplus] job=${job.jobID} faction=${job.factionID} type=${job.typeID} quantity=${job.quantity} from=${job.sourceStationID} to=${job.destinationStationID}`);
        const carriers = require("./livingFreightCarriers").cargoActorIDs(flight, livingState);
        require("../../../_secondary/capsuleerRecovery/freightCustody").freezeCargo(job, flight, livingState.actors,
          Math.min(carriers.length, Math.max(1, Math.ceil(job.cargoVolume / (Math.max(1, job.cargoCapacityM3) * 0.9)))));
        flight.freightJobID = job.jobID;
        markFlight(flight);
        if (staged) await reserveStaged(job, flight, nowMs, services.stageWait);
        else {
          checkpoint(job, nowMs);
          reserve(job, flight, nowMs);
        }
        round?.assigned(flight, candidate, pickupLoads.remaining);
        state.metrics.jobsCreated = Number(state.metrics.jobsCreated || 0) + 1;
        state.metrics.unitsReserved = Number(state.metrics.unitsReserved || 0) + job.quantity;
        for (const row of opportunities) {
          if (row.factionID !== job.factionID || row.good.typeID !== job.typeID) continue;
          if (row.sourceStation.stationID === job.sourceStationID) row.sourceAvailable = Math.max(0, row.sourceAvailable - job.quantity);
          if (row.destinationStation.stationID === job.destinationStationID) {
            row.destinationNeeded = Math.max(0, row.destinationNeeded - job.quantity);
            row.factoryInputNeeded = Math.max(0, (row.factoryInputNeeded || 0) - job.quantity);
          }
        }
        pickupLoads.loaded(flight, candidate);
        share.assigned(flight, candidate);
        assigned++;
        used.add(flight.flightID);

      } catch (error) {
        failItem(state, "factionFreightPlanning", flight, error, nowMs, services.reportFailure);
      }
    }
    }
    // Reaching the pickup earns one revalidation, not an indefinite claim on
    // vanished stock. A crew with no matching load goes home with its escort.
    for (const flight of flights) {
      if (flight.shipmentEscort?.pickupStationID && (flight.shipmentEscort.factionLogistics === true ||
          flight.shipmentEscort?.factionLogistics == null && services.publicFreightEnabled?.() === false) &&
          !flight.freightJobID && escorts.awaitingPickup(flight, getDockedStationID(flight))) {
        flight.shipmentEscort.pickupFinished = true; markFlight(flight);
      }
    }
    // Idle flights faction freight may not use (no hauler at the front of the roster).
    if (state.metrics) state.metrics.freightFlightsWithoutHauler = unassignable;
    round?.finish(pickupLoads.remaining, assigned >= limit);
    return assigned;
  }
  return { reconcile, reconcileStaged, settleWork: work, dispatchWork, plan, recoverCarriers };
}

module.exports = { configuredReserveDepth, hasCargoHauler, residentReserves, buildTargets, buildTargetsAsync, buildOpportunities, buildOpportunitiesAsync, prepareMiningDeposits, createFactionLogistics, logisticsGood };
