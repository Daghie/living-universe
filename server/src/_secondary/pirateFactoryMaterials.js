"use strict";

const engine = require("../modApi");
const ACTIVE = new Set(["reserving", "in_transit", "delivery_pending"]);
const positive = n => Math.max(0, Math.trunc(Number(n) || 0));

// One deposit batch owns this index. World records and station stock are visited
// once at construction; each deposit only visits its ores and its faction's needs.
function createMaterialAllocator(state, d) {
  const refining = engine.livingEconomyReprocessing;
  const lendable = engine.livingLendableStock;
  const needs = new Map(), pools = new Map(), inbound = new Map();
  const oreTypeIDs = new Set(d.oreGoods.map(ore => ore.typeID));
  const yields = new Map();
  const efficiency = stationID => {
    if (!yields.has(stationID)) yields.set(stationID, d.efficiency(stationID));
    return yields.get(stationID);
  };
  const key = (factionID, typeID) => `${factionID}:${typeID}`;
  const at = (stationID, typeID) => `${stationID}:${typeID}`;
  for (const job of Object.values(state.jobs || {})) {
    if (!job.factionLogistics || !ACTIVE.has(job.status)) continue;
    const address = at(job.destinationStationID, job.typeID);
    inbound.set(address, (inbound.get(address) || 0) + positive(job.quantity));
  }
  const requests = new Map(), rawRequests = new Map();
  for (const row of d.requirements()) {
    const employer = d.employer(row.corporationID);
    if (row.demandKind !== "production_input" || !employer?.pirate) continue;
    const good = d.catalog.getGood(row.typeID);
    if (d.catalog.isMiningResourceGood?.(good) || oreTypeIDs.has(row.typeID)) {
      const address = `${employer.factionID}:${at(row.stationID, row.typeID)}`;
      rawRequests.set(address, (rawRequests.get(address) || 0) + positive(row.remainingQuantity));
      continue;
    }
    if (!d.catalog.isMineralGood(good)) continue;
    const address = `${employer.factionID}:${at(row.stationID, row.typeID)}`;
    const request = requests.get(address) || { factionID: employer.factionID, stationID: row.stationID, typeID: row.typeID, quantity: 0 };
    request.quantity += positive(row.remainingQuantity);
    requests.set(address, request);
  }
  const factoryNeeds = new Map();
  const reserveGoods = (d.catalog.PROCUREMENT_INPUT_GOODS || []).filter(good => d.catalog.isMineralGood(good));
  // Reserve targets are obligations even without an open manufacturing line.
  // A zero-quantity row makes the finite pool below account for their holdings.
  for (const station of d.stations) {
    const employer = d.employer(station.corporationID);
    if (!employer?.pirate) continue;
    for (const good of reserveGoods) {
      const address = `${employer.factionID}:${at(station.stationID, good.typeID)}`;
      if (!requests.has(address)) requests.set(address, { factionID: employer.factionID,
        stationID: station.stationID, typeID: good.typeID, quantity: 0 });
    }
  }
  const marks = new Map();
  for (const mark of Object.values(state.refineEarmarks || {})) {
    const address = at(mark.destStationID, mark.typeID);
    if (!marks.has(address)) marks.set(address, []);
    marks.get(address).push(mark);
  }
  for (const request of requests.values()) {
    const address = key(request.factionID, request.typeID);
    if (!pools.has(address)) {
      const pool = lendable.createPool();
      for (const station of d.stations) {
        if (d.employer(station.corporationID)?.factionID !== request.factionID) continue;
        if (pool.byStation.has(Number(station.stationID))) continue;
        const keep = lendable.keepTarget(station, request.typeID, d.catalog, lendable.REQUEST_CLASS.FACTORY);
        lendable.addStation(pool, station.stationID, d.available(request.factionID, request.typeID, station.stationID), keep);
        pool.byStation.get(Number(station.stationID)).keep = keep;
      }
      pools.set(address, pool);
    }
  }
  const take = (holding, quantity) => {
    const used = Math.min(holding?.held || 0, quantity);
    if (holding) {
      holding.held -= used;
      holding.surplus = Math.max(0, holding.held - holding.keep);
    }
    return used;
  };
  // First protect/use every request's local stock and inbound cargo. Then lend
  // remaining surplus/earmarks once, so two HQs cannot count the same units twice.
  for (const request of requests.values()) {
    const pool = pools.get(key(request.factionID, request.typeID));
    const missing = Math.max(0, request.quantity - (inbound.get(at(request.stationID, request.typeID)) || 0));
    request.missing = missing - take(pool.byStation.get(Number(request.stationID)), missing);
  }
  for (const request of requests.values()) {
    const address = key(request.factionID, request.typeID);
    const pool = pools.get(address);
    const earmarks = marks.get(at(request.stationID, request.typeID)) || [];
    let missing = request.missing;
    for (const [stationID, holding] of pool.byStation) {
      if (stationID === Number(request.stationID) || missing <= 0) continue;
      const earmarked = earmarks.filter(mark => Number(mark.dockStationID) === stationID)
        .reduce((sum, mark) => sum + positive(mark.quantity), 0);
      const lendableUnits = Math.max(holding.surplus, Math.min(holding.held, earmarked));
      missing -= take(holding, Math.min(missing, lendableUnits));
    }
    needs.set(address, (needs.get(address) || 0) + missing);
  }
  for (const [address, quantity] of needs) factoryNeeds.set(address, quantity);
  const seenReserves = new Set();
  const reserveGaps = new Map(), reserveSurplus = new Map();
  for (const station of d.stations) {
    const employer = d.employer(station.corporationID);
    if (!employer?.pirate || seenReserves.has(`${employer.factionID}:${station.stationID}`)) continue;
    seenReserves.add(`${employer.factionID}:${station.stationID}`);
    for (const good of reserveGoods) {
      const address = key(employer.factionID, good.typeID);
      const holding = pools.get(address)?.byStation.get(Number(station.stationID));
      const request = requests.get(`${employer.factionID}:${at(station.stationID, good.typeID)}`);
      const extraInbound = Math.max(0, (inbound.get(at(station.stationID, good.typeID)) || 0) - request.quantity);
      const balance = (holding?.held || 0) + extraInbound - lendable.keepTarget(station, good.typeID, d.catalog);
      reserveGaps.set(address, (reserveGaps.get(address) || 0) + Math.max(0, -balance));
      reserveSurplus.set(address, (reserveSurplus.get(address) || 0) + Math.max(0, balance));
    }
  }
  for (const [address, gap] of reserveGaps) needs.set(address, (needs.get(address) || 0) + Math.max(0, gap - (reserveSurplus.get(address) || 0)));
  const spend = (factionID, outputs) => {
    for (const output of outputs) {
      const address = key(factionID, output.typeID);
      needs.set(address, Math.max(0, (needs.get(address) || 0) - output.quantity));
      factoryNeeds.set(address, Math.max(0, (factoryNeeds.get(address) || 0) - output.quantity));
    }
  };
  const reserved = new Map();
  for (const run of Object.values(state.reprocessingRuns || {})) {
    if (run.status !== "pending") continue;
    const employer = d.employer(run.corporationID);
    if (!employer?.pirate) continue;
    spend(employer.factionID, (run.outputs || []).filter(o => !(run.creditedTypeIDs || []).includes(o.typeID) && !require("./refineryIdentity").isHeld(run, o.typeID)));
    if (!run.oreDebitedAtMs) {
      const address = `${employer.factionID}:${at(run.stationID, run.oreTypeID)}`;
      reserved.set(address, (reserved.get(address) || 0) + positive(run.oreUnits));
    }
  }
  const remainders = new Map();
  const rawNeeds = new Map(), rawFactoryNeeds = new Map();
  const accountOre = (factionID, stationID, items, protectRaw = true) => {
    for (const item of items) {
      const rawKey = key(factionID, item.typeID);
      const rawUsed = protectRaw ? Math.min(positive(item.quantity), rawNeeds.get(rawKey) || 0) : 0;
      rawNeeds.set(rawKey, Math.max(0, (rawNeeds.get(rawKey) || 0) - rawUsed));
      rawFactoryNeeds.set(rawKey, Math.max(0, (rawFactoryNeeds.get(rawKey) || 0) - rawUsed));
      if (!oreTypeIDs.has(item.typeID)) continue;
      const portion = refining.describeOrePortion(d.reprocessing, item.typeID, efficiency(stationID));
      if (!portion) continue;
      const address = `${factionID}:${at(stationID, item.typeID)}`;
      const quantity = item.quantity - rawUsed + (remainders.get(address) || 0);
      remainders.set(address, quantity % portion.portionSize);
      spend(factionID, refining.buildRunOutputs(portion, Math.floor(quantity / portion.portionSize)));
    }
  };
  // Protect all raw shelves before treating any dock's excess as refinery feed.
  // Otherwise stock waiting for freight is mined again at another base.
  const visited = new Set(), extraOre = [];
  const rawGoods = d.catalog.isMiningResourceGood
    ? (d.catalog.TRADE_GOODS || d.oreGoods).filter(d.catalog.isMiningResourceGood)
    : d.oreGoods;
  for (const station of d.stations) {
    const employer = d.employer(station.corporationID);
    if (!employer?.pirate || visited.has(`${employer.factionID}:${station.stationID}`)) continue;
    visited.add(`${employer.factionID}:${station.stationID}`);
    for (const ore of rawGoods) {
      const held = Math.max(0, d.available(employer.factionID, ore.typeID, station.stationID) -
        (reserved.get(`${employer.factionID}:${at(station.stationID, ore.typeID)}`) || 0)) +
        (inbound.get(at(station.stationID, ore.typeID)) || 0);
      const target = lendable.keepTarget(station, ore.typeID, d.catalog);
      const rawKey = key(employer.factionID, ore.typeID);
      const factoryQuantity = rawRequests.get(`${employer.factionID}:${at(station.stationID, ore.typeID)}`) || 0;
      const room = Math.max(0, target + factoryQuantity - held);
      rawNeeds.set(rawKey, (rawNeeds.get(rawKey) || 0) + room);
      rawFactoryNeeds.set(rawKey, (rawFactoryNeeds.get(rawKey) || 0) + Math.max(0, factoryQuantity - held));
      const quantity = Math.max(0, held - target - factoryQuantity);
      if (quantity) extraOre.push({ factionID: employer.factionID, stationID: station.stationID, typeID: ore.typeID, quantity });
    }
  }
  for (const ore of extraOre) accountOre(ore.factionID, ore.stationID, [ore]);
  // A frozen credit that has not reached custody yet also covers its request.
  for (const deposit of Object.values(state.miningDeposits || {})) {
    const plan = deposit.pirateOreSettlement;
    if (deposit.status !== "pending" || !plan?.keptItems?.length || d.receipt(plan)) continue;
    const employer = d.employer(plan.corporationID);
    if (employer?.pirate) accountOre(employer.factionID, plan.stationID, plan.keptItems);
  }
  const keep = function keep(deposit, corporationID) {
    const factionID = d.employer(corporationID)?.factionID;
    const items = [];
    for (const ore of deposit.ore || []) {
      const rawQuantity = Math.min(positive(ore.quantity), rawNeeds.get(key(factionID, ore.typeID)) || 0);
      const portion = oreTypeIDs.has(ore.typeID)
        ? refining.describeOrePortion(d.reprocessing, ore.typeID, efficiency(deposit.destinationStationID)) : null;
      if (!portion || !refining.isFactoryRefinableOre(ore.typeID, true)) {
        if (rawQuantity) { items.push({ typeID: ore.typeID, quantity: rawQuantity }); accountOre(factionID, deposit.destinationStationID, items.slice(-1)); }
        continue;
      }
      let portions = 0;
      for (const [typeID, output] of portion.perPortion) {
        if (output > 0) portions = Math.max(portions, Math.ceil((needs.get(key(factionID, typeID)) || 0) / output));
      }
      const quantity = Math.min(positive(ore.quantity), rawQuantity + Math.max(0, portions * portion.portionSize -
        (remainders.get(`${factionID}:${at(deposit.destinationStationID, ore.typeID)}`) || 0)));
      if (!quantity) continue;
      items.push({ typeID: ore.typeID, quantity });
      accountOre(factionID, deposit.destinationStationID, [{ typeID: ore.typeID, quantity }]);
    }
    return items;
  };
  keep.shortfalls = () => [...needs].filter(([, quantity]) => quantity > 0).map(([address, shortfall]) => {
    const [factionID, mineralTypeID] = address.split(":").map(Number);
    return { factionID, mineralTypeID, shortfall, factoryShortfall: factoryNeeds.get(address) || 0 };
  }).concat([...rawNeeds].filter(([, quantity]) => quantity > 0).map(([address, shortfall]) => {
    const [factionID, oreTypeID] = address.split(":").map(Number);
    return { factionID, oreTypeID, shortfall, factoryShortfall: rawFactoryNeeds.get(address) || 0 };
  }));
  return keep;
}

// Refining uses pirate headquarters and the owner's selected factory/reserve
// docks. Generic stock authority at an existing patrol base does not add a dock.
function materialStations(ledger, catalog, original) {
  const result = new Map(original.map(station => [`${station.corporationID}:${station.stationID}`, station]));
  for (const base of ledger.factionAccess.stations()) {
    const owner = engine.factionProductionOwners.getEmployer(base.corporationID);
    if (!owner?.pirate && owner?.specialty !== "mining") continue;
    if (owner.pirate && base.kind !== "headquarters" &&
        base.pirateFacility !== true && base.pirateReserveDock !== true) continue;
    const reserveOnly = !owner.pirate || base.pirateReserveDock && !base.pirateFacility;
    const station = reserveOnly
      ? catalog.getFactionReserveStation(base) : catalog.getStation(base.stationID);
    if (station) {
      const key = `${base.corporationID}:${base.stationID}`;
      result.set(key, { ...station, ...base, reserveOnly, ...result.get(key), factionResourceAccess: true });
    }
  }
  return [...result.values()];
}

module.exports = { createMaterialAllocator, materialStations };
