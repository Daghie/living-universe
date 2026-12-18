"use strict";
const { failItem } = require("../../../_secondary/economyFailureIsolation");
const { randomUUID } = require("node:crypto");
const employers = require("../../../services/corporation/empireEmployers");
const { highsec } = require("./livingEmpireTerritory");
const escorted = require("../../../_secondary/marketEscortedRoutes");
// b27 Card 2: the pirate employer rows (empire + pirate). Only ever asked for a marked pick-up route or a pirate buyer;
// every empire path keeps the empire registry above.
const owners = () => require("./factionProductionOwners");
// b29 #593-B: the cross-faction trade mark and route rule (station-collection:trade:<seller>:).
const crossFactionTrade = () => require("../../../_secondary/factionMarkets/crossFactionTrade");
const pirateOwner = id => { const row = owners().getEmployer(id); return row?.pirate ? row : null; };

// `claimed` (b27): the flight's pirate home claim (Set of system IDs), passed by callers that hold the territory plan.
function publicRouteAllowed({ world, flight, route, claimed = null, ownHighsec = null, atWar = ownerID => {
  const time = BigInt(Date.now()) * 10000n + 116444736000000000n;
  return require("../../../services/corporation/warRuntimeState").listWarsForOwner(ownerID)
    .some(war => !war.timeFinished || BigInt(war.timeFinished) > time);
} }) {
  if (!route?.collectionJobID || flight?.freightJobID !== route.collectionJobID ||
      !["hauler", "convoy"].includes(flight.family) ||
      !(employers.getEmployer(flight.homeCorporationID) ||
        (escorted.isEscortedRoute(route) && pirateOwner(flight.homeCorporationID))) || !Array.isArray(route.systemIDs) ||
      !Array.isArray(route.endpointStationIDs) || route.endpointStationIDs.length !== 2 ||
      route.systemIDs.length < 2 || route.systemIDs.length > 13) return false;
  const stations = route.endpointStationIDs.map(id => world.getStationByID(Number(id)));
  if (stations.some(station => !station || !Number.isSafeInteger(Number(station.stationID)) ||
      Number(station.stationID) < 60000000 || Number(station.stationID) >= 64000000)) return false;
  if (Number(stations[0].solarSystemID) !== Number(route.systemIDs[0]) ||
      Number(stations[1].solarSystemID) !== Number(route.systemIDs.at(-1))) return false;
  if (atWar(flight.homeCorporationID) || stations.some(station => atWar(Number(station.corporationID || station.ownerID)))) return false;
  // b26 Card 1: an escorted pick-up (job ID mark, created only with the switch on) may also cross low-sec, never null-sec.
  // b27: the route kind (job ID sub-prefix) picks the rule; a pirate route is judged against its own claim.
  if (escorted.isEscortedRoute(route)) {
    const pirate = !employers.getEmployer(flight.homeCorporationID);
    const kind = escorted.routeKind(route.collectionJobID);
    // #594 (b29): `ownHighsec(systemID)` (reserve passes the faction's) makes the empire's high-sec systems on the
    // route its OWN (marketEscortedRoutes.js:6-7). Without it another empire's high-sec passed here and was refused
    // only later by routeFlyable, after every escort check, as a bare TRADING_ROUTE_UNAVAILABLE. Omitted: as before.
    if (!pirate) return kind === "lowsec" && escorted.systemsAllowed(world, route.systemIDs, ownHighsec);
    return escorted.routeAllowed({ world, kind, systemIDs: route.systemIDs, claimed: claimSet(claimed), pirate: true });
  }
  // b29 #593-B: a cross-faction pick-up (trade mark) is public high-sec in the buyer's OR the named seller's own space.
  if (crossFactionTrade().isTradeRoute(route)) {
    return route.systemIDs.every(id => highsec(world.getSolarSystemByID(Number(id)))) &&
      crossFactionTrade().routeAllowed({ systemIDs: route.systemIDs,
        buyerFactionID: employers.getEmployer(flight.homeCorporationID)?.factionID,
        sellerFactionID: crossFactionTrade().sellerOf(route.collectionJobID), permits: crossFactionTrade().worldPermits(world) });
  }
  return route.systemIDs.every(id => highsec(world.getSolarSystemByID(Number(id))));
}

function claimSet(claimed) {
  if (!claimed) return null;
  const set = claimed instanceof Set ? claimed : new Set([...claimed].map(Number));
  return set.size ? set : null;
}

// A collection that makes no progress for this long is hung: a flight that cannot fly its route, one that fell out of
// the scheduler, a hauler that was never released. Legs and docks take minutes, so half an hour of an unchanged
// journey is generous. The deadline is world (simulation) time.
const COLLECTION_STALL_MS = 30 * 60 * 1000;
// The world clock is real time plus an offset, so it keeps running while the server is off and can jump.
// Reconciles run every pulse (seconds). A job last seen longer ago than this was not watched in between, so the
// time since its last progress says nothing about the journey: the deadline starts again.
const COLLECTION_UNWATCHED_MS = 5 * 60 * 1000;
// The one wait the stall clock does not count: the hauler is at the market and the exchange owns the purchase, but no
// saga was ever recorded. Nothing else bounds it (the exchange only retries), so it holds one of the 8 slots and the
// escrow. After this much WATCHED time (downtime does not count) the unstarted purchase is refunded, once.
const COLLECTION_PURCHASE_WAIT_MS = 2 * 60 * 60 * 1000;
// b30: a collection that ends stalled or cancelled names itself in the log once (only collectionError on the job
// said why before). At most END_LOG_LINES_PER_MIN lines a minute per world (keyed by state, so a rebuilt collection
// shares it); the next minute's first line first writes how many were dropped.
const END_LOG_LINES_PER_MIN = 20;
const END_LOG_WINDOW_MS = 60_000;
const endLogWindows = new WeakMap();

// The exchange owns the purchase (saga recorded, or the hauler is at the market and the fill may be on its way):
// no cancel here may refund it. Used by the stall deadline and by sentHome.
const purchaseOwnedByExchange = (job, trade) => trade?.status === "purchasing" &&
  (Boolean(trade.marketSaga) || (job.status === "delivery_pending" && !trade.collection?.returning));

// b29: the territory check sent this hauler home (livingTerritoryGoHome: docked at its base, journey dropped), so its
// open pick-up can no longer be flown. Cancel the job now, exactly as the stall deadline does after 30 minutes; the next
// reconcile runs the same refund branch (cancel the purchase / refuse the goods, release the hauler, close the job,
// once). Not while the exchange owns the purchase: as for the stall, that case waits for the saga. Returns the job or null.
function sentHome({ state, flight, nowMs, checkpoint = () => {}, log = () => {} }) {
  const job = state?.jobs?.[flight?.freightJobID];
  if (!job || !job.stationCollection || job.collectionClosed || ["lost", "cancelled"].includes(job.status) ||
      job.assignedFlightID !== flight.flightID) return null;
  const trade = state.stationTrades?.[job.stationTradeID];
  if (purchaseOwnedByExchange(job, trade)) return null;
  job.collectionError = "COLLECTION_SENT_HOME"; job.status = "cancelled"; job.lastUpdatedAtMs = nowMs;
  checkpoint(job.jobID, trade?.tradeID);
  log(`[StationCollection] sent-home job=${job.jobID} faction=${job.factionID} flight=${flight.flightID} ` +
    `trade=${trade?.tradeID || "-"}`);
  return job;
}

function hasCargoHauler(flight, livingState) {
  return flight?.family === "hauler" && Array.isArray(flight.actorIDs) &&
    livingState.actors?.[flight.actorIDs[0]]?.role === "hauler";
}

function createStationCollection({ state, world, routePlanner, ledger, getDockedStationID,
  getFlightLogisticsProfile, assignRoute, markFlight, checkpoint, completeJob, exchange, reportFailure,
  // Whether runFlight lets this hauler fly the whole route. The territorial population owns that rule.
  routeFlyable = (livingState, flight, route) =>
    require("./livingTerritorialPopulation").collectionRouteFlyable(livingState, flight, route, world),
  stallMs = COLLECTION_STALL_MS,
  // b26 Card 1: null while livingEconomyMarketEscortedRoutesEnabled is off (no escorted pick-up is reserved), else
  // { giveUpMs, perFaction, cooloffMs }. Open escorted pick-ups always finish under their own mark.
  escortedRoutes = () => null,
  // The shipment call's escort predicate (b27 must-fix 2): empire Escort Corps and pirate all-escort wings.
  employerOf = flight => require("./livingSpecialtyProtection").employer(flight),
  // b27: a pirate corporation's home claim (system IDs), from the territory plan.
  pirateClaim = (livingState, corporationID) => require("./livingTerritories").forState(livingState)
    .corporation(corporationID)?.pirateTerritory?.claimedSystemIDs || null,
  // Whether a system is red on the faction's danger map (attacked in the last 30 min): no escorted buy from there.
  dangerRed = (factionID, systemID) => require("../../../_secondary/livingDangerMap").shared().isRed(factionID, systemID),
  // #594 (b29): whether a high-sec system is the empire faction's own - the rule routeFlyable (collectionRouteFlyable)
  // applies, asked in the escorted route test so a route through another empire's high-sec gets the escort route reason.
  ownHighsec = (factionID, systemID) => require("./livingTerritories").permits(world, factionID, systemID),
  log = line => require("../../../utils/logger").info(line) }) {
  // b30: log only; a failure here never changes the job.
  function noteEnded(event, job, trade, flight, nowMs, extra = "") {
    try {
      const at = Number(nowMs);
      let window = endLogWindows.get(state);
      if (!window || !(at >= window.startMs && at - window.startMs < END_LOG_WINDOW_MS)) {
        if (window?.suppressed) {
          log(`[StationCollection] ended-suppressed count=${window.suppressed} window_s=${END_LOG_WINDOW_MS / 1000}`);
        }
        window = { startMs: at, lines: 0, suppressed: 0 };
        endLogWindows.set(state, window);
      }
      if (window.lines >= END_LOG_LINES_PER_MIN) { window.suppressed++; return; }
      window.lines++;
      const kind = trade?.marketImport ? "import" : job.marketEscort ? "escorted" : trade?.kind === "consign" ? "consign" : "plain";
      log(`[StationCollection] ${event} job=${job.jobID} faction=${job.factionID ?? "unknown"} trade=${trade?.tradeID || job.stationTradeID || "none"} ` +
        `kind=${kind} flight=${flight?.flightID || job.assignedFlightID || "none"} phase=${flight?.phase || "none"} ` +
        `system=${flight?.currentSystemID ?? "none"} error=${job.collectionError || "none"}${extra}`);
    } catch { /* the line is diagnostics only */ }
  }
  function station(id) {
    const row = world.getStationByID(Number(id));
    return row && { ...row, stationID: Number(id), systemID: Number(row.solarSystemID) };
  }
  function route(from, to, jobID) {
    const source = station(from), destination = station(to);
    if (!source || !destination) return null;
    const path = source.systemID === destination.systemID
      ? require("./livingStationTransfer").buildRoute(source, destination)
      : routePlanner.buildRouteSpec(source, destination);
    return path && { ...path, collectionJobID: jobID, routeID: `station_collection_${jobID}_${from}_${to}` };
  }
  // b26 review must-fix 4: wing and pick-up counts for all factions, one pass each, at most once per pulse.
  let escortCensus = null;
  function censusFor(livingState, nowMs) {
    if (escortCensus?.nowMs !== nowMs) escortCensus = { nowMs, rows: escorted.census(livingState, state.jobs, employerOf) };
    return escortCensus.rows;
  }
  function save(job, trade) { checkpoint(job.jobID, trade?.tradeID); }
  function release(job, flight, status, nowMs) {
    completeJob(job, flight, status, nowMs);
    job.collectionClosed = true;
    save(job, state.stationTrades?.[job.stationTradeID]);
  }
  // `notes` is an optional out-parameter: notes.blocker names why a hauler was found but no route could be reserved.
  // #594 (b29): notes.miss names every other null answer (they were silent, so run8's empire low-sec pick-up left no
  // reason): COLLECTION_NOT_AUTHORIZED, COLLECTION_CAP (8 open), NO_HAULER (no free docked cargo hauler of the
  // faction at the destination), HAULER_CARGO (its hold or cargo value takes not one unit), ROUTE_PROFILE (no route,
  // or the hauler's profile may not fly it), ROUTE_NOT_PUBLIC (not all high-sec, and no escorted route applies).
  // notes.blocker / notes.escortBlocker keep their meaning; miss is set only when neither is.
  function reserve(input, livingState, nowMs, notes = null) {
    let miss = "NO_HAULER";
    const missed = reason => { if (notes && !notes.blocker && !notes.escortBlocker) notes.miss = reason; return null; };
    // b27: a pirate buyer only while pirate pick-ups are on (the switch is read here, in reserve, only).
    const pirateBuyer = employers.getEmployer(input.corporationID) ? null
      : escortedRoutes()?.pirates === true ? pirateOwner(input.corporationID) : null;
    const employer = employers.getEmployer(input.corporationID) || pirateBuyer;
    if (!employer || !ledger.factionAccess.authorize(employer, input.destinationStationID)) return missed("COLLECTION_NOT_AUTHORIZED");
    const active = Object.values(state.jobs || {}).filter(job => ["reserving", "in_transit", "delivery_pending"].includes(job.status));
    // Collection consumes existing pilots. Its own ceiling also bounds lookup and recovery work.
    if (active.filter(job => job.stationCollection).length >= 8) return missed("COLLECTION_CAP");
    let routeRefused = false, tradeRefused = false;
    // b26 Card 1: the escorted checks for this call, asked at most once: switch, faction, seller system not red, cap,
    // then a free wing (more free wings than pick-ups already waiting at home).
    let escortGate;
    const escortAllowed = () => {
      if (escortGate === undefined) {
        // Off: one flag read, nothing else (no job or flight pass).
        const settings = escortedRoutes();
        const allowed = settings && escorted.factionAllowed(employer, { pirates: settings.pirates === true });
        const seller = allowed ? station(input.stationID) : null;
        const counts = seller && !dangerRed(employer.factionID, seller.systemID) ? censusFor(livingState, nowMs).get(employer.factionID) : null;
        escortGate = !allowed || !seller ? { blocker: null }
          : !counts ? { blocker: "TRADING_ESCORT_DANGER" }
            // Coordinator ruling 16 Nov: a pick-up hauler lost at this seller station -> no pick-up there for the cool-off.
            : escorted.coolingOff(state, employer.factionID, seller.stationID, nowMs, settings.cooloffMs || 0)
              ? { blocker: "TRADING_ESCORT_COOLOFF" }
            : counts.open >= settings.perFaction ? { blocker: "TRADING_ESCORT_CAP" }
              // An empire keeps Card 1's order (wing before route, same counters). For a pirate the wing test runs
              // once the route kind is known (a home pick-up takes no wing).
              : !pirateBuyer && counts.free <= counts.waiting ? { blocker: "TRADING_ESCORT_NO_WING", detail: { free: counts.free, waiting: counts.waiting } }
                : { settings, counts };
      }
      return escortGate;
    };
    for (const flight of Object.values(livingState.flights || {})) {
      if (flight.phase !== "docked" || flight.materialized || flight.retirementOperationID ||
          flight.freightJobID || flight.freightReposition || flight.soloSplitHeld ||
          !hasCargoHauler(flight, livingState) ||
          (pirateBuyer ? pirateOwner(flight.homeCorporationID)?.factionID
            : employers.getEmployer(flight.homeCorporationID)?.factionID) !== employer.factionID ||
          getDockedStationID(flight) !== input.destinationStationID) continue;
      const profile = getFlightLogisticsProfile(flight);
      let quantity = Math.min(input.quantity, Math.floor(profile.capacityM3 / input.volume),
        Math.floor(profile.maximumCargoValueISK / input.price));
      if (!Number.isSafeInteger(quantity) || quantity <= 0) { miss = "HAULER_CARGO"; continue; }
      // b29 #593-B: a cross-faction pick-up (only station trading names one, only while its switch is on) flies under
      // the trade mark: buyer's or seller's high-sec only. Refused: no other kind of route is tried.
      const traded = input.crossFactionTrade && !pirateBuyer ? input.crossFactionTrade : null;
      let jobID = traded ? crossFactionTrade().newJobID(traded.sellerFactionID) : `station-collection:${randomUUID()}`;
      let outbound = route(input.destinationStationID, input.stationID, jobID);
      let inbound = route(input.stationID, input.destinationStationID, jobID);
      let candidateFlight = { ...flight, freightJobID: jobID };
      if (!outbound || !inbound || !routePlanner.routeSupportsProfile(outbound, profile) ||
          !routePlanner.routeSupportsProfile(inbound, profile)) { miss = "ROUTE_PROFILE"; continue; }
      let marketEscort = null;
      if (traded && (!publicRouteAllowed({ world, flight: candidateFlight, route: outbound }) ||
          !publicRouteAllowed({ world, flight: candidateFlight, route: inbound }))) {
        // The rule reads only the route and the buying faction: the same for every docked hauler, so final for the call.
        tradeRefused = true; break;
      }
      if (!traded && (!publicRouteAllowed({ world, flight: candidateFlight, route: outbound }) ||
          !publicRouteAllowed({ world, flight: candidateFlight, route: inbound }))) {
        // b26 Card 1: the same pair under the escorted mark (own high-sec + low-sec, no null-sec, <= 12 jumps).
        // Off, or refused: exactly the old `continue`.
        const gate = escortAllowed();
        if (!gate.settings) {
          if (gate.blocker && notes) { notes.escortBlocker = gate.blocker; if (gate.detail) notes.escortDetail = gate.detail; }
          if (gate.blocker) break;
          miss = "ROUTE_NOT_PUBLIC";
          continue;
        }
        // b27: a pirate tries its home claim first (no escort), then low-sec on its claim; an empire low-sec only.
        // The claim of the hauler's own corporation: the same one allowsRoute, the detour and the shipment call read.
        const claimed = pirateBuyer ? claimSet(pirateClaim(livingState, flight.homeCorporationID)) : null;
        let kind = null;
        // #594: an empire's high-sec systems must be its own (another empire's high-sec -> TRADING_ESCORT_ROUTE here).
        const own = pirateBuyer ? null : id => ownHighsec(employer.factionID, id);
        for (const candidate of pirateBuyer ? ["home", "lowsec"] : ["lowsec"]) {
          jobID = `${candidate === "home" ? escorted.HOME_PREFIX : escorted.JOB_PREFIX}${randomUUID()}`;
          outbound = route(input.destinationStationID, input.stationID, jobID);
          inbound = route(input.stationID, input.destinationStationID, jobID);
          candidateFlight = { ...flight, freightJobID: jobID };
          if (publicRouteAllowed({ world, flight: candidateFlight, route: outbound, claimed, ownHighsec: own }) &&
              publicRouteAllowed({ world, flight: candidateFlight, route: inbound, claimed, ownHighsec: own })) { kind = candidate; break; }
        }
        if (!kind) {
          if (notes) {
            notes.escortBlocker = "TRADING_ESCORT_ROUTE";
            if (outbound?.systemIDs) notes.escortDetail = { jumps: outbound.systemIDs.length - 1 };
          }
          break;
        }
        if (kind !== "home" && gate.counts.free <= gate.counts.waiting) {
          if (notes) { notes.escortBlocker = "TRADING_ESCORT_NO_WING"; notes.escortDetail = { free: gate.counts.free, waiting: gate.counts.waiting }; }
          break;
        }
        // Review must-fix 1a/1c: the ask plus the freight markup (1% per jump) must stay within the buyer's price limit.
        // A caller that names no limit gets no escorted pick-up.
        if (!Number.isFinite(Number(input.priceLimit)) ||
            !escorted.withinPriceLimit(input.price, outbound.systemIDs.length - 1, input.priceLimit)) {
          if (notes) {
            notes.escortBlocker = "TRADING_ESCORT_PRICE";
            notes.escortDetail = { jumps: outbound.systemIDs.length - 1, limit: Number(input.priceLimit) };
          }
          break;
        }
        // b27 coordinator ruling: a pirate faction's pick-ups spend at most percent x spendable cash per world day.
        let budget = null;
        if (pirateBuyer) {
          budget = escorted.pirateBudget(state, employer.factionID, nowMs, gate.settings.pirateDailyPercent, input.spendableISK);
          quantity = Math.min(quantity, Math.floor(budget.left / input.price));
          if (!(quantity > 0)) {
            if (notes) notes.escortBlocker = "TRADING_PICKUP_DAILY_CAP";
            break;
          }
        }
        marketEscort = { giveUpMs: kind === "home" ? 0 : gate.settings.giveUpMs, waitMs: 0,
          lowsecSystems: outbound.systemIDs.filter(id => escorted.lowsecSystem(world, id)).length,
          ...(pirateBuyer ? { kind, pirate: true, budgetDay: budget.row.day } : {}) };
        marketEscort.budget = budget;
      }
      // The same territory rule runFlight applies, asked now rather than after the money is in escrow.
      if (!routeFlyable(livingState, candidateFlight, outbound) || !routeFlyable(livingState, candidateFlight, inbound)) {
        if (traded) tradeRefused = true; else routeRefused = true;
        continue;
      }
      const job = { jobID, cargoActorIDs: [flight.actorIDs[0]], stationCollection: true, kind: "station_collection", status: "reserving",
        corporationID: input.corporationID, factionID: employer.factionID, assignedFlightID: flight.flightID,
        sourceStationID: input.destinationStationID, destinationStationID: input.stationID,
        collectionHomeStationID: input.destinationStationID, typeID: input.typeID, typeName: input.typeName,
        quantity, cargoVolume: quantity * input.volume, cargoCapacityM3: profile.capacityM3,
        routeID: outbound.routeID, routeSpec: outbound, returnRouteSpec: inbound, dynamicRoute: true,
        createdAtMs: nowMs, lastUpdatedAtMs: nowMs, sourceReservationStatus: "not-required",
        // b26: the escorted pick-up's own rule (give-up limit snapshotted, so a restart keeps it) and its risk band.
        ...(marketEscort ? { marketEscort, riskBand: marketEscort.kind === "home" ? "nullsec" : "lowsec" } : {}) };
      // b27 review: the route kind (job ID sub-prefix) and the job's own kind must agree, or nothing is reserved.
      if (marketEscort && escorted.routeKind(jobID) !== (marketEscort.kind || "lowsec")) {
        throw new Error(`MARKET_PICKUP_KIND_MISMATCH ${jobID} ${marketEscort.kind}`);
      }
      // The day budget is spent exactly once, in the same synchronous step (and checkpoint) as the job.
      const budget = marketEscort?.budget;
      if (marketEscort) delete marketEscort.budget;
      if (budget) budget.spend(input.price * quantity);
      state.jobs[jobID] = job;
      if (marketEscort) censusFor(livingState, nowMs).noteReserved(employer.factionID, marketEscort.kind === "home");
      save(job);
      flight.freightJobID = jobID;
      markFlight(flight);
      return { jobID, quantity, ...(marketEscort ? { escorted: { jumps: outbound.systemIDs.length - 1,
        lowsecSystems: marketEscort.lowsecSystems,
        // b27: a pirate pick-up names its kind; an empire answer is Card 1's, unchanged.
        ...(marketEscort.pirate ? { kind: marketEscort.kind, pirate: true } : {}) } } : {}) };
    }
    if (routeRefused && notes) notes.blocker = "TRADING_ROUTE_UNAVAILABLE";
    // b29 #593-B: no route under the trade rule (a third empire, low-sec or > 12 jumps on the way).
    else if (tradeRefused && notes) notes.blocker = "TRADING_TRADE_ROUTE";
    return missed(miss);
  }

  // What counts as progress: any change in the job, its trade or where the hauler is on its journey.
  // A purchase with a live market saga (filled or still being resolved) cannot be cancelled by us, and a cancel there
  // would discard goods that are about to arrive. The deadline waits for the saga to resolve.
  // The same holds from the hauler's arrival at the market until the purchase has landed: the exchange owns the trade
  // then, and cancelling before its saga is recorded could refund escrow for a fill that is already on its way.
  const purchaseOwned = purchaseOwnedByExchange;
  const purchaseWaiting = (job, trade) => trade?.status === "purchasing" && !trade.marketSaga &&
    job.status === "delivery_pending" && !trade.collection?.returning;
  // b26 Card 1: an escorted pick-up whose hauler is still docked at home on its outbound leg is waiting for its escort
  // wing (protection.hold keeps a mandatory shipment docked until the wing is on station). Nothing else holds it there.
  // A pirate home pick-up (b27) calls no escort, so it never waits for one: the stall clock runs as for any collection.
  const escortWaiting = (job, trade, flight) => Boolean(job.marketEscort) && escorted.isEscortedJobID(job.jobID) &&
    job.marketEscort.kind !== "home" &&
    !job.marketEscort.departedAtMs && job.status === "in_transit" && !trade?.collection?.returning &&
    flight?.phase === "docked" && getDockedStationID(flight) === job.collectionHomeStationID;
  // An escorted hauler away from home keeps its job until it docks at home, so it never sits in low-sec on a route
  // runFlight would refuse once no job owns it.
  const escortedAway = (job, flight) => Boolean(job.marketEscort) && flight?.phase === "docked" &&
    getDockedStationID(flight) !== job.collectionHomeStationID;
  function sendEscortedHome(job, flight, nowMs) {
    if (!escortedAway(job, flight) || job.marketEscort.homeboundRouteAssigned) return;
    const back = job.returnRouteSpec;
    if (back && Number(back.endpointStationIDs?.[0]) === Number(getDockedStationID(flight)) &&
        assignRoute(flight, back, nowMs)) {
      job.marketEscort.homeboundRouteAssigned = true;
      if (!Number.isFinite(job.homewardAtMs)) job.homewardAtMs = nowMs;
    }
  }
  // b26: the seller station's loss cool-off, once per escorted job. A kill shows as the flight gone, the hauler actor gone
  // from a flight that remains, or the economy's freight-loss paths marking the job lost (convoy-loss,
  // assigned-flight-missing). Our own cancels (give-up, stall, purchase timeout) are not losses.
  const KILL_REASONS = new Set(["convoy-loss", "assigned-flight-missing"]);
  function noteEscortedLoss(job, trade, nowMs) {
    if (!job.marketEscort || job.marketEscort.lossNotedAtMs || !trade) return;
    job.marketEscort.lossNotedAtMs = nowMs;
    escorted.noteLoss(state, job.factionID, trade.stationID, nowMs);
    log(`[MarketEscort] hauler-lost job=${job.jobID} faction=${job.factionID} source_station=${trade.stationID} ` +
      `purchased=${trade.status === "awaiting_collection" || Boolean(trade.marketSaga) ? "yes" : "no"}`);
  }
  function progressKey(job, trade, flight) {
    return [job.status, trade?.status, trade?.collection?.returning ? 1 : 0, flight?.phase, flight?.currentSystemID,
      flight?.currentNodeIndex, flight?.routeID, flight ? getDockedStationID(flight) : ""].join("|");
  }
  function noteProgress(job, livingState, nowMs) {
    if (!job.stationCollection || job.collectionClosed) return;
    const key = progressKey(job, state.stationTrades?.[job.stationTradeID], livingState.flights?.[job.assignedFlightID]);
    if (job.progressKey !== key || purchaseOwned(job, state.stationTrades?.[job.stationTradeID])) {
      job.progressKey = key; job.progressAtMs = nowMs;
    }
    // Watched time spent waiting for an unstarted purchase; any other state (a saga appearing, the purchase landing) starts over.
    const gap = Number.isFinite(job.lastSeenAtMs) ? nowMs - job.lastSeenAtMs : 0;
    if (purchaseWaiting(job, state.stationTrades?.[job.stationTradeID])) {
      job.purchaseWaitMs = (job.purchaseWaitMs || 0) + (gap > 0 && gap <= COLLECTION_UNWATCHED_MS ? gap : 0);
    } else if (job.purchaseWaitMs) job.purchaseWaitMs = 0;
    // b26: watched time waiting at home for the escort wing. The stall clock does not run meanwhile (the give-up limit
    // owns that wait; 0 = wait for ever). The first pass that finds the hauler gone from its home dock records departure.
    const flight = livingState.flights?.[job.assignedFlightID];
    if (job.marketEscort && !job.marketEscort.departedAtMs && !job.collectionClosed &&
        !["lost", "cancelled"].includes(job.status)) {
      if (escortWaiting(job, state.stationTrades?.[job.stationTradeID], flight)) {
        job.marketEscort.waitMs = (job.marketEscort.waitMs || 0) + (gap > 0 && gap <= COLLECTION_UNWATCHED_MS ? gap : 0);
        job.progressAtMs = nowMs;
      } else if (job.status === "in_transit" && flight && flight.phase !== "docked") {
        job.marketEscort.departedAtMs = nowMs;
        log(`[MarketEscort] departed job=${job.jobID} faction=${job.factionID} flight=${flight.flightID} ` +
          `escort=${flight.shipmentEscort ? "yes" : "no"} waited_min=${Math.round((job.marketEscort.waitMs || 0) / 60000)}`);
      }
    }
    job.lastSeenAtMs = nowMs;
  }
  function reconcile(livingState, nowMs) {
    for (const job of Object.values(state.jobs || {})) {
      try {
        if (!job.stationCollection || job.collectionClosed) continue;
        const flight = livingState.flights?.[job.assignedFlightID];
        const trade = state.stationTrades?.[job.stationTradeID];
        if (!trade) {
          release(job, flight, "cancelled", nowMs);
          noteEnded("cancelled", job, null, flight, nowMs, " cause=trade-missing");
          continue;
        }
        save(job, trade);
        // Not watched for a while (server stopped, clock jumped): the gap is not a stall.
        if (Number.isFinite(job.lastSeenAtMs) && Math.abs(nowMs - job.lastSeenAtMs) > COLLECTION_UNWATCHED_MS) {
          job.progressAtMs = nowMs;
        }
        // A hung collection ends through the same refund paths as a lost hauler, once: the job is cancelled here and
        // the branch below cancels the purchase or collects the loss and closes the job.
        // Unstarted purchase at the market for too long: refund it. The saga is re-checked here, in the same synchronous
        // step as the cancel; the exchange is only driven from later stages of the same pulse, never concurrently.
        if (!["lost", "cancelled"].includes(job.status) && purchaseWaiting(job, trade) &&
            (job.purchaseWaitMs || 0) >= COLLECTION_PURCHASE_WAIT_MS) {
          job.collectionError = "COLLECTION_PURCHASE_TIMEOUT"; job.status = "cancelled"; save(job, trade);
          noteEnded("cancelled", job, trade, flight, nowMs, ` purchase_wait_min=${Math.round((job.purchaseWaitMs || 0) / 60000)}`);
        }
        // b26 give-up: no escort wing before departure within the limit. The hauler never left, the purchase never
        // started, so the branch below refunds once (cancelCollectionPurchase) and frees the hauler. 0 = for ever.
        if (!["lost", "cancelled"].includes(job.status) && escortWaiting(job, trade, flight) &&
            job.marketEscort.giveUpMs > 0 && (job.marketEscort.waitMs || 0) >= job.marketEscort.giveUpMs) {
          job.collectionError = "COLLECTION_ESCORT_TIMEOUT"; job.status = "cancelled"; save(job, trade);
          log(`[MarketEscort] give-up job=${job.jobID} faction=${job.factionID} trade=${trade.tradeID} ` +
            `waited_min=${Math.round(job.marketEscort.waitMs / 60000)} refund=${trade.status === "purchasing" && !trade.marketSaga ? "once" : "none"}`);
        }
        if (!["lost", "cancelled"].includes(job.status) && Number.isFinite(job.progressAtMs) && !purchaseOwned(job, trade) &&
            nowMs - job.progressAtMs >= stallMs) {
          job.collectionError = "COLLECTION_STALLED"; job.status = "cancelled";
          // A hauler caught mid-route keeps the cancelled job until it docks, so its own collection route stays legal
          // (runFlight refuses that route once no job owns it) and it flies it out and returns to normal duty.
          if (flight && flight.phase !== "docked") job.homewardAtMs = nowMs;
          save(job, trade);
          noteEnded("stalled", job, trade, flight, nowMs, ` no_progress_min=${Math.round((nowMs - job.progressAtMs) / 60000)} ` +
            `homeward=${Number.isFinite(job.homewardAtMs) ? "y" : "n"}`);
        }
        if (!flight || ["lost", "cancelled"].includes(job.status)) {
          // b26: a killed escorted hauler starts the seller station's loss cool-off, once per job.
          if (!flight || KILL_REASONS.has(job.failureReason) || !hasCargoHauler(flight, livingState)) noteEscortedLoss(job, trade, nowMs);
          job.status = "lost";
          save(job, trade);
          if (trade.status === "purchasing" && !trade.marketSaga) exchange().cancelCollectionPurchase(trade.tradeID);
          if (trade.status === "awaiting_collection") exchange().collect(trade.tradeID, false);
          if (["lost", "rejected"].includes(trade.status)) {
            // b26: an escorted hauler docked away from home (the low-sec station) is sent home on its saved return route.
            if (flight) sendEscortedHome(job, flight, nowMs);
            // Still flying home: keep the job on it, for at most one more deadline so a flight that cannot move does not
            // hold the collection slot for ever.
            if (Number.isFinite(job.homewardAtMs) && flight && (flight.phase !== "docked" || escortedAway(job, flight)) &&
                nowMs - job.homewardAtMs < stallMs) { save(job, trade); continue; }
            release(job, flight, "lost", nowMs);
          }
          continue;
        }
        if (flight && !hasCargoHauler(flight, livingState)) {
          job.collectionError = "HAULER_REQUIRED"; noteEscortedLoss(job, trade, nowMs); save(job, trade);
          if (trade.status === "purchasing" && !trade.marketSaga) {
            job.status = "lost"; save(job, trade);
            exchange().cancelCollectionPurchase(trade.tradeID);
            release(job, flight, "lost", nowMs);
          }
          continue;
        }
        // A saved collection owns its hauler even if the world checkpoint lagged
        // behind the economy checkpoint at shutdown.
        if (flight.freightJobID && flight.freightJobID !== job.jobID) {
          job.collectionError = "HAULER_ALREADY_ASSIGNED"; save(job, trade); continue;
        }
        flight.freightJobID = job.jobID;
        markFlight(flight);
        if (job.status === "reserving") {
          if (!assignRoute(flight, job.routeSpec, nowMs)) continue;
          job.status = "in_transit"; job.reservedAtMs = nowMs; save(job, trade);
        }
        if (job.status === "in_transit" && flight.phase === "docked" &&
            getDockedStationID(flight) === job.destinationStationID) {
          job.status = "delivery_pending"; save(job, trade);
        }
        if (job.status === "in_transit" && flight.routeID !== job.routeID) {
          const onRoute = job.routeSpec.systemIDs.includes(Number(flight.currentSystemID));
          if (!onRoute || !assignRoute(flight, job.routeSpec, nowMs, { preserveProgress: true })) {
            job.collectionError = "COLLECTION_ROUTE_RECOVERY_HELD"; save(job, trade); continue;
          }
          delete job.collectionError; save(job, trade);
        }
        if (job.status !== "delivery_pending") continue;
        if (!trade.collection.returning) {
          if (getDockedStationID(flight) !== trade.stationID) continue;
          // b29: an escorted / pirate pick-up names its arrival at the seller once (departed ... delivered in between).
          if (job.marketEscort && !trade.collection.ready) {
            log(`[MarketEscort] arrived job=${job.jobID} faction=${job.factionID} kind=${job.marketEscort.kind || "lowsec"} ` +
              `pirate=${job.marketEscort.pirate ? 1 : 0} flight=${flight.flightID} seller_station=${trade.stationID}`);
          }
          trade.collection.ready = true;
          save(job, trade);
          if (!["awaiting_collection", "rejected"].includes(trade.status)) continue;
          if (!assignRoute(flight, job.returnRouteSpec, nowMs)) continue;
          trade.collection.returning = true;
          job.sourceStationID = trade.stationID;
          job.destinationStationID = trade.destinationStationID;
          job.routeSpec = job.returnRouteSpec; job.routeID = job.routeSpec.routeID;
          job.status = "in_transit"; job.lastUpdatedAtMs = nowMs;
          // An empty return still has a journey to finish; its manifest remains
          // marked rejected and cannot credit stock at arrival.
          save(job, trade);
        } else {
          if (getDockedStationID(flight) !== trade.destinationStationID) continue;
          const bought = trade.status === "awaiting_collection";
          if (bought) exchange().collect(trade.tradeID, true);
          release(job, flight, "delivered", nowMs);
          // b29: the trip's end, so a run can prove an escorted / pirate pick-up came home (there was only departed /
          // hauler-lost / give-up before). goods=no: an empty return (the purchase was refused at the seller).
          // b30: goods=no names the seller's refusal (the trade row's reason), which was only on the row before.
          if (job.marketEscort) {
            log(`[MarketEscort] delivered job=${job.jobID} faction=${job.factionID} kind=${job.marketEscort.kind || "lowsec"} ` +
              `pirate=${job.marketEscort.pirate ? 1 : 0} flight=${flight.flightID} home_station=${trade.destinationStationID} ` +
              `seller_station=${trade.stationID} type=${trade.typeID} quantity=${trade.quantity} goods=${bought ? "yes" : "no"}` +
              (bought ? "" : ` reason=${String(trade.reason || "unknown").replace(/\s+/g, "_")}`) +
              (Number.isFinite(job.createdAtMs) ? ` trip_min=${Math.round((nowMs - job.createdAtMs) / 60000)}` : ""));
          }
        }

      } catch (error) {
        failItem(state, "stationCollection", job, error, nowMs, reportFailure);
      } finally {
        try { noteProgress(job, livingState, nowMs); } catch { /* progress bookkeeping never blocks settlement */ }
      }
    }
  }
  return { reserve, reconcile };
}

module.exports = { publicRouteAllowed, createStationCollection, sentHome, COLLECTION_STALL_MS, COLLECTION_UNWATCHED_MS, COLLECTION_PURCHASE_WAIT_MS };
