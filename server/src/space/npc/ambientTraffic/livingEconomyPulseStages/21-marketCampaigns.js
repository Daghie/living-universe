"use strict";

// b27 L7 trade wars (_secondary/factionMarkets/campaigns.js), after industry and before station trading. Default off.
// OFF: one flag read; the trade-war state is PARKED once (1.0.2 MK-3: kept, not deleted; the price hooks see nothing and
// premium bids are cancelled by the procurement review). ON resumes the parked wars with their chests and spend. ON: globally once per sim hour (one stamp in the state, whichever shard runs
// first): adopt spend from durable rows, detect wars from the conflict encounters, close and open campaigns, and
// cancel a closed campaign's own asks for free (at most 8 per run).
// Market lane B (7 Dec 2026, owner item 3), each behind its own switch (default off while building):
//   economic trigger: price pressure between two empires in one region (>=8 goods undercut 3%, or >=8 procurement
//     lines won) at two hourly checks opens a war, the same way border tension does;
//   cold start: a world past COLD_START_AFTER_MS with no campaign gets the strongest economic pair/region once;
//   basket growth: +20 goods per sim day of war toward 120, in the owner's pool order (ammo, modules, drones, gas,
//     ice, minerals, then PI and salvage; ships only with their own switch);
//   war order lanes: spend counted on SOLD units and war asks/bids allowed beside the normal caps;
//   phantom bid floor: a war ask never sits under a standing bid (phantom bids included), so no buy-cheap ->
//     sell-to-phantom ISK loop.
// TEST ONLY: EVEJS_TEST_TRADE_WAR (tradeWarProof.js) adds 2 booked engagements to what war detection reads.

const campaigns = require("../../../../_secondary/factionMarkets/campaigns");
const tradeWarProof = require("../../../../_secondary/factionMarkets/tradeWarProof");
// The hostile border map is static for a process: built on first use, per world-data object.
const bordersByWorld = new WeakMap();
const securityBands = require("../../../securityBands");

// Market lane B pool order (owner Q4): ammo, modules, drones, gas, ice, minerals first; then PI and salvage.
// Ships are last and only under their own switch (campaigns.js holds the one rank table).
const categoryRank = good => campaigns.categoryRank(good?.category);

module.exports = {
  id: "marketCampaigns",
  order: 211,
  requires: ["runtimeState", "tradeWarsEnabled", "markEconomyMetaDirty", "getStationExchange", "accountFor",
    "getCorporationStockLedger", "catalog", "tradeWarEconomicTriggerEnabled", "tradeWarColdStartEnabled",
    "tradeWarBasketGrowthEnabled", "tradeWarTwoCampaignsEnabled", "tradeWarOrderLanesEnabled",
    "tradeWarShipsEnabled", "tradeWarPhantomBidFloorEnabled"],

  async run({ port, livingState, nowMs }) {
    if (port.tradeWarsEnabled() !== true) {
      if (campaigns.pause(port.runtimeState)) port.markEconomyMetaDirty();
      return;
    }
    if (campaigns.resume(port.runtimeState)) port.markEconomyMetaDirty();
    const tradeWars = campaigns.createTradeWars({ root: port.runtimeState, nowMs, markDirty: port.markEconomyMetaDirty });
    if (!tradeWars.due()) return;
    const employers = require("../factionProductionOwners");
    const worldData = require("../../../worldData");
    const reader = require("../livingConflictFactions").createFactionReader(livingState || {});
    const { areFriendly } = require("../../governance/factionFriendship");
    const exchange = port.getStationExchange();
    const trades = exchange.list();
    const orders = Object.values(port.runtimeState.procurement?.orders || {});
    // Market lane B switches. Each is read once per run; a campaign records the modes it opened with, so its rules
    // stay stable even if the switch moves mid-war.
    const laneEnabled = port.tradeWarOrderLanesEnabled?.() === true;
    const modes = {
      spendOnSold: laneEnabled,
      warLanes: laneEnabled,
      growth: port.tradeWarBasketGrowthEnabled?.() === true,
      twoCampaigns: port.tradeWarTwoCampaignsEnabled?.() === true,
      ships: port.tradeWarShipsEnabled?.() === true,
      bidFloor: port.tradeWarPhantomBidFloorEnabled?.() === true,
    };
    // The 20-good starting basket belongs to the widened engine: with every lane switch off a campaign keeps
    // the b27 3+2 basket, so shipping these switches OFF changes nothing.
    modes.wideBasket = modes.spendOnSold || modes.warLanes || modes.growth || modes.twoCampaigns || modes.ships;
    // War spend on SOLD units: settle the war asks' cumulative sold quantity before adoption (same ids, no double
    // count). With the lane off this is a no-op for legacy campaigns (noteSold ignores them).
    if (laneEnabled) tradeWars.settleSales(trades);
    tradeWars.adopt({ trades, orders });
    const empire = new Set(employers.EMPLOYERS.filter(row => !row.pirate).map(row => Number(row.factionID)));
    const corpOf = factionID => employers.EMPLOYERS.find(row => Number(row.factionID) === Number(factionID) && !row.pirate)?.corporationID;
    const regionOfStation = stationID => Number(port.catalog.getStation?.(stationID)?.regionID ||
      worldData.getStationByID(Number(stationID))?.regionID) || 0;
    const factionOf = corporationID => employers.getEmployer(corporationID)?.factionID;
    const treasury = require("../../../../_secondary/factionMarkets/treasury");
    const spendableCents = factionID => {
      const account = corpOf(factionID) && port.accountFor(corpOf(factionID));
      return account ? Math.max(0, treasury.spendable(account)) : 0;
    };
    const pool = port.getCorporationStockLedger().factionResources;
    const goodOf = typeID => port.catalog.getGood?.(Number(typeID)) || null;
    const allowedCategory = typeID => modes.ships || goodOf(typeID)?.category !== "ship";
    // The region's two pools, computed once per region: undercut = enemy faction asks the faction can also stock
    // (it has stock at one of its stations there), premium = types the enemy has open procurement bids for.
    const regionPools = regionID => {
      const enemyAsks = new Map();
      for (const row of trades) {
        if (row?.kind !== "sell" || row.status !== "open") continue;
        const owner = factionOf(row.corporationID);
        if (!owner || !empire.has(owner)) continue;
        if (regionOfStation(row.stationID) !== regionID) continue;
        if (!enemyAsks.has(owner)) enemyAsks.set(owner, new Map());
        const asks = enemyAsks.get(owner);
        asks.set(row.typeID, Math.min(asks.get(row.typeID) ?? Infinity, Number(row.price)));
      }
      const ownStations = new Map();
      for (const station of port.catalog.STATIONS || []) {
        const owner = Number(station.factionID) || factionOf(station.corporationID);
        if (!owner || regionOfStation(station.stationID) !== regionID) continue;
        if (!ownStations.has(owner)) ownStations.set(owner, new Set());
        ownStations.get(owner).add(Number(station.stationID));
      }
      const wanted = new Map();
      for (const order of orders) {
        if (order?.state !== "open") continue;
        const owner = factionOf(order.corporationID);
        if (!owner || !empire.has(owner)) continue;
        if (regionOfStation(order.stationID) !== regionID) continue;
        if (!wanted.has(owner)) wanted.set(owner, new Map());
        const bids = wanted.get(owner);
        bids.set(order.typeID, (bids.get(order.typeID) || 0) + Number(order.remainingQuantity || 0) * Number(order.price || 0));
      }
      return { enemyAsks, ownStations, wanted };
    };
    // Candidate rows for one faction against one enemy in one region, already in the owner's pool order and
    // excluding the types the campaign already carries. `limit` is the tranche size.
    // Market lane B (R4): `wide` false keeps b27's exact comparators -- undercut by enemy ask then typeID,
    // premium by value then typeID, and no category/ship filter -- so a campaign opened with every lane switch off
    // picks the same goods as before the upgrade. A widened basket sorts by the owner's pool order (category rank)
    // first and keeps the ship filter.
    const candidatesFor = (factionID, enemyFactionID, regionID, exclude, limit, undercutLimit, wide = true) => {
      const { enemyAsks, ownStations, wanted } = regionPools(regionID);
      const stations = [...(ownStations.get(Number(factionID)) || [])];
      const rankOf = typeID => categoryRank(goodOf(typeID));
      const rankFirst = wide ? (a, b) => rankOf(a[0]) - rankOf(b[0]) : () => 0;
      const enemy = enemyAsks.get(Number(enemyFactionID)) || new Map();
      const undercut = [...enemy]
        .filter(([typeID]) => !exclude.has(Number(typeID)) && (!wide || allowedCategory(typeID)))
        .filter(([typeID]) => stations.some(stationID => Number(pool.available(factionID, typeID, stationID)) > 0))
        .sort((a, b) => rankFirst(a, b) || a[1] - b[1] || a[0] - b[0])
        .slice(0, undercutLimit)
        .map(([typeID, enemyAsk]) => ({ typeID: Number(typeID), mode: "undercut", enemyAsk }));
      const wantedBy = wanted.get(Number(enemyFactionID)) || new Map();
      const premium = [...wantedBy]
        .filter(([typeID]) => !exclude.has(Number(typeID)) && !undercut.some(row => row.typeID === Number(typeID)) &&
          (!wide || allowedCategory(typeID)))
        .sort((a, b) => rankFirst(a, b) || b[1] - a[1] || a[0] - b[0])
        .slice(0, Math.max(0, limit - undercut.length))
        .map(([typeID]) => ({ typeID: Number(typeID), mode: "premium" }));
      return [...undercut, ...premium];
    };
    const pickBasket = async (factionID, enemyFactionID, regionID, campaignModes) => {
      if (campaignModes?.wideBasket !== true) {
        // Legacy b27 basket: 3 undercut + 2 premium in the b27 order (no category rank).
        const rows = candidatesFor(factionID, enemyFactionID, regionID, new Set(),
          campaigns.TRADE_WAR.UNDERCUT_TYPES + campaigns.TRADE_WAR.PREMIUM_TYPES, campaigns.TRADE_WAR.UNDERCUT_TYPES, false);
        return rows;
      }
      return candidatesFor(factionID, enemyFactionID, regionID, new Set(), campaigns.TRADE_WAR.INITIAL_GOODS,
        campaigns.TRADE_WAR.INITIAL_UNDERCUT);
    };
    // Basket growth: the next tranche in the same pool order, never a type the campaign already carries.
    const growBasket = async campaign => {
      const exclude = new Set((campaign.basket || []).map(row => Number(row.typeID)));
      const maxGoods = Math.min(campaigns.TRADE_WAR.MAX_GOODS, Math.max(1, Number(campaign.maxGoods) || campaigns.TRADE_WAR.MAX_GOODS));
      const room = Math.max(0, maxGoods - exclude.size);
      if (!(room > 0)) return [];
      return candidatesFor(campaign.factionID, campaign.enemyFactionID, campaign.regionID, exclude,
        Math.min(room, campaigns.TRADE_WAR.GROWTH_GOODS), campaigns.TRADE_WAR.GROWTH_GOODS);
    };
    // Economic casus belli (market lane B): per region and directed empire pair, count goods where the enemy's ask
    // undercuts the faction's by >= UNDERCUT, and types where only the enemy is bidding (a procurement line won).
    // The pure read lives in campaigns.js so a test can drive it without the pulse. Both switches off: no read.
    const triggerOn = port.tradeWarEconomicTriggerEnabled?.() === true;
    const coldStartOn = port.tradeWarColdStartEnabled?.() === true;
    const pairs = triggerOn || coldStartOn
      ? campaigns.economicSignals({ trades, orders, factionOf, regionOfStation,
        isEmpire: id => empire.has(Number(id)), friendly: areFriendly, stations: port.catalog.STATIONS || [] })
      : [];
    const signals = pairs.filter(pair => pair.goods >= campaigns.TRADE_WAR.ECONOMIC_GOODS ||
      pair.procurementWins >= campaigns.TRADE_WAR.ECONOMIC_GOODS);
    // A pair that just fought rests like the border-tension trigger: no back-to-back economic wars.
    const cooling = triggerOn || coldStartOn
      ? require("../../../../_secondary/factionMarkets/borderTension")
        .coolingPairs(campaigns.stateOf(port.runtimeState), nowMs)
      : new Set();
    let economicWars = new Map();
    if (signals.length && triggerOn) {
      economicWars = campaigns.applyEconomicTension({ state: tradeWars.state, signals, nowMs, cooling,
        markDirty: port.markEconomyMetaDirty });
    }
    // Cold start candidates: the strongest economic pair/region first (goods + procurement wins), then any other
    // region where two empires both have market rows. `pickBasket` decides whether a candidate can actually open.
    const coldStartCandidates = (() => {
      if (!coldStartOn) return null;
      const seen = new Set(), ranked = [];
      for (const pair of pairs) {
        const key = `${pair.factionID}:${pair.enemyFactionID}:${pair.regionID}`;
        if (seen.has(key)) continue;
        if (cooling.has(`${Math.min(pair.factionID, pair.enemyFactionID)}:${Math.max(pair.factionID, pair.enemyFactionID)}`)) continue;
        seen.add(key);
        ranked.push({ ...pair, score: pair.goods + pair.procurementWins });
      }
      return ranked.sort((a, b) => b.score - a.score || a.factionID - b.factionID)
        .slice(0, 6).map(({ factionID, enemyFactionID, regionID }) => ({ factionID, enemyFactionID, regionID }));
    })();
    // Basket (no market read): undercut = types the enemy has open faction asks for in the region AND the faction
    // holds stock of at one of its stations there; premium = types the enemy has open procurement bids for there.
    // The enemy's lowest faction sell order in a book (faction asks are source "living_station" rows owned by a
    // faction employer corporation).
    // TEST ONLY (EVEJS_TEST_TRADE_WAR, _secondary/factionMarkets/tradeWarProof.js): unset = one cached env read.
    let seen = { encounters: livingState?.encounters, flights: livingState?.flights };
    const proofSpec = tradeWarProof.readSpec();
    if (proofSpec) {
      const ownStationsOf = factionID => (port.catalog.STATIONS || []).filter(station =>
        (Number(station.factionID) || employers.getEmployer(station.corporationID)?.factionID) === Number(factionID))
        .map(station => ({ stationID: Number(station.stationID), regionID: regionOfStation(station.stationID),
          solarSystemID: Number(station.solarSystemID || worldData.getStationByID(Number(station.stationID))?.solarSystemID) || 0 }))
        .filter(row => row.regionID > 0 && row.solarSystemID > 0);
      const regionsByEnemy = new Map();
      const noteRegion = (corporationID, stationID) => {
        const factionID = employers.getEmployer(corporationID)?.factionID;
        if (!factionID) return;
        if (!regionsByEnemy.has(factionID)) regionsByEnemy.set(factionID, new Map());
        const regions = regionsByEnemy.get(factionID), regionID = regionOfStation(stationID);
        if (regionID > 0 && !regions.has(regionID)) {
          regions.set(regionID, Number(port.catalog.getStation?.(stationID)?.solarSystemID ||
            worldData.getStationByID(Number(stationID))?.solarSystemID) || 0);
        }
      };
      for (const row of trades) if (row?.kind === "sell" && row.status === "open") noteRegion(row.corporationID, row.stationID);
      for (const order of orders) if (order?.state === "open") noteRegion(order.corporationID, order.stationID);
      seen = await tradeWarProof.book({ spec: proofSpec, state: campaigns.stateOf(port.runtimeState), nowMs, ...seen,
        empires: empire, friendly: areFriendly, corpOf, stationsOf: ownStationsOf,
        enemyRegions: factionID => regionsByEnemy.get(Number(factionID)) || new Map(), pickBasket,
        log: line => require("../../../../utils/logger").info(line), markDirty: port.markEconomyMetaDirty });
    }
    // b29 #580 (B-lite, borderTension.js): two non-friendly empires with armed patrols at the same LOW-SEC border gate at two
    // hourly checks within 24 h give the war detection its engagements (never in high-sec: the owner rule). Signals only: nothing is stored but a tiny
    // per-pair timestamp map in the trade-war state, and no combat changes.
    let borderStats = { presence: 0, rows: 0, contested: {}, skippedHighsec: 0 };
    if (port.tradeWarBorderTensionEnabled?.() !== false) {
      const borderTension = require("../../../../_secondary/factionMarkets/borderTension");
      const territory = require("../livingEmpireTerritory");
      let borders = bordersByWorld.get(worldData);
      if (!borders) {
        try {
          const authority = territory.forWorld(worldData);
          borders = borderTension.buildBorders({ systems: worldData.getSolarSystems(), ownerOf: system => territory.owner(system), neighbours: id => authority.graph.get(Number(id)), friendly: (a, b) => areFriendly(a, b),
          isEmpire: id => empire.has(Number(id)),
            isLowsec: id => securityBands.classifySystem(worldData.getSolarSystemByID(Number(id))) === "lowsec" });
        } catch (_error) { borders = new Map(); }       // no world data (a bare CI checkout): no borders, no tension
        bordersByWorld.set(worldData, borders);
      }
      const trade = campaigns.stateOf(port.runtimeState);
      const booked = borderTension.book({ borders, flights: livingState?.flights, actors: livingState?.actors,
        factionOf: flight => reader.faction(flight),
        corpOf, tension: trade.tension ||= {}, nowMs, cooling: borderTension.coolingPairs(trade, nowMs),
        markDirty: port.markEconomyMetaDirty });
      borderStats = booked.stats;
      seen = { encounters: { ...seen.encounters, ...booked.encounters }, flights: { ...seen.flights, ...booked.flights } };
    }
    // One count per hostile pair (the proof night reads whether any border gate is contested at all).
    const contestedText = Object.entries(borderStats.contested || {}).map(([pair, n]) => `${pair.replace(":", "/")}=${n}`).join(";") || "none";
    const tally = {};
    const wars = campaigns.detectWars({ encounters: seen.encounters, flights: seen.flights,
      factionOf: flight => reader.faction(flight), friendly: (a, b) => areFriendly(a, b), isEmpire: id => empire.has(Number(id)),
      regionOfSystem: systemID => Number(worldData.getSolarSystemByID(Number(systemID))?.regionID) || 0, nowMs, tally });
    for (const [key, war] of economicWars) if (!wars.has(key) || wars.get(key).count < war.count) wars.set(key, war);
    // Once per sim hour (this stage returns above until the check is due): is the REAL trigger starved? Counts only.
    // G1: with every lane switch off the line stays byte-identical to b27 (the legacy world suite anchors it at
    // skippedHighsec=0); the lane-B counters appear only when a widening switch is on.
    const laneAny = laneEnabled || triggerOn || coldStartOn || modes.growth || modes.twoCampaigns ||
      modes.ships || modes.bidFloor;
    require("../../../../utils/logger").info(`[TradeWars] diag theaters=${tally.theaters} taggedFlights=${tally.taggedFlights} ` +
      `empirePairs=${tally.empirePairs} wars=${wars.size} engagements=${tally.engagements} ` +
      `borderTension=${borderStats.rows} presence=${borderStats.presence} contested=${contestedText} skippedHighsec=${borderStats.skippedHighsec}` +
      (laneAny ? ` economicSignals=${signals.length} economicWars=${economicWars.size}` : ""));
    const cancelCampaignOrders = async (campaign, limit) => {
      const open = trades.filter(row => row?.kind === "sell" && row.tradeWarCampaignID === campaign.id &&
        ["open", "cancelling", "reserving", "placing"].includes(row.status));
      let cancelled = 0;
      for (const row of open) {
        if (cancelled >= limit || row.status !== "open" || !row.orderID) continue;
        try { await exchange.cancel(row.orderID); cancelled++; } catch (_error) { /* the next run tries again */ }
      }
      return open.filter(row => ["open", "cancelling", "reserving", "placing"].includes(row.status)).length;
    };
    const worldAgeMs = Math.max(0, nowMs - (Number(port.runtimeState.createdAtMs) || nowMs));
    const result = await tradeWars.check({ wars, spendableCents, pickBasket, growBasket, cancelCampaignOrders,
      modes, coldStartCandidates, worldAgeMs });
    const log = require("../../../../utils/logger");
    for (const c of result.opened || []) {
      log.info(`[TradeWars] opened campaign=${c.id} faction=${c.factionID} enemy=${c.enemyFactionID} region=${c.regionID} ` +
        `budget_isk=${c.budgetCents / 100} basket=${(c.basket || []).map(row => `${row.mode}:${row.typeID}`).join(",")}` +
        `${c.modes?.spendOnSold ? " spend=sold" : ""}`);
    }
    for (const c of result.grown || []) {
      log.info(`[TradeWars] grew campaign=${c.id} faction=${c.factionID} goods=${(c.basket || []).length} max=${c.maxGoods}`);
    }
    if (result.coldStarted) {
      log.info(`[TradeWars] cold start campaign=${result.coldStarted.id} faction=${result.coldStarted.factionID} ` +
        `enemy=${result.coldStarted.enemyFactionID} region=${result.coldStarted.regionID}`);
    }
    for (const c of result.closed || []) {
      log.info(`[TradeWars] closed campaign=${c.id} reason=${c.closeReason} spent_isk=${c.spentCents / 100} budget_isk=${c.budgetCents / 100}`);
    }
  },
};
