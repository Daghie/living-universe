"use strict";

const assert = require("node:assert/strict");
const root = "../../src/space/npc/ambientTraffic/";
const { NOW } = require("./domesticFreight");

function reach(ctx, counts = null) {
  const plan = require(root + "livingTerritories").forAudit(ctx.state.corporateTerritories, { snapshot: true });
  const scope = ctx.territorial.freightScope(ctx.state, ctx.world, plan);
  return require("../../src/_secondary/freightSourceReach").createFreightSourceReach({
    livingState: ctx.state, employerOf: require(root + "factionProductionOwners").getEmployer,
    hasCargoHauler: require(root + "livingFactionLogistics").hasCargoHauler,
    getFlightLogisticsProfile: ctx.native.getFlightLogisticsProfile,
    allowsRoute: (flight, route) => {
      if (counts) counts.permissions++;
      return ctx.territorial.allowsRoute(ctx.state, flight, route, ctx.world, plan);
    },
    domestic: (flight, route) => scope.domestic(flight, route),
    routeSupportsProfile: ctx.planner.routeSupportsProfile,
    reportFailure: (_flight, error) => { throw error; },
  });
}

function fixture() {
  const ctx = require("./domesticFreight").fixture();
  const factionID = ctx.flight.homeFactionID;
  const canHaul = reach(ctx);
  const own = ctx.ledger.factionAccess.materialStations().filter(base => base.factionID === factionID &&
    base.stationID !== ctx.destination.stationID).map(base => {
    const station = ctx.catalog.getStation(base.stationID);
    const route = ctx.planner.buildRouteSpec(station, ctx.destination, factionID);
    const jumps = route && (require(root + "livingStationTransfer").isStationTransferSpec(route) ? 0 : route.systemIDs.length - 1);
    return { base, station, route, jumps, reachable: !!route && canHaul(route, factionID) };
  });
  const reachable = own.filter(row => row.reachable).sort((a, b) => a.jumps - b.jumps || a.station.stationID - b.station.stationID);
  assert.ok(reachable.length >= 6, "at least six real authorized reachable source stations");
  const near = reachable[0], far = reachable.at(-1);
  assert.ok(near.jumps < far.jumps, "real source distances differ");
  let tie;
  for (let i = 0; i + 1 < reachable.length; i++) {
    if (reachable[i].jumps === reachable[i + 1].jumps) { tie = reachable.slice(i, i + 2); break; }
  }
  assert.ok(tie, "real equal-distance stations");
  const foreign = ctx.ledger.factionAccess.materialStations().find(base => base.factionID !== factionID);
  assert.ok(foreign);
  function credit(row, quantity, typeID = 34) {
    assert.equal(ctx.ledger.factionResources.credit({ corporationID: row.base.corporationID,
      stationID: row.station.stationID, token: `source-fixture:${typeID}:${row.station.stationID}:${quantity}`,
      items: [{ typeID, quantity }] }).success, true);
  }
  const quantities = new Map();
  for (const row of reachable) {
    const quantity = row === near ? 41 : 100000 + row.station.stationID % 10000;
    credit(row, quantity);
    quantities.set(row.station.stationID, ctx.ledger.factionResources.available(factionID, 34, row.station.stationID));
  }
  credit({ base: foreign, station: ctx.catalog.getStation(foreign.stationID) }, 9000000);
  return { ...ctx, factionID, reachable, near, far, tie, foreign, quantities, credit };
}

function offers(ctx, options = {}) {
  const logistics = require(root + "livingFactionLogistics");
  const access = ctx.ledger.factionAccess.planningSnapshot();
  const targets = logistics.buildTargets({ state: ctx.eco, livingState: ctx.state,
    pool: ctx.ledger.factionResources, access: { ...access, materialStations: () => [] },
    catalog: { ...ctx.catalog, PROCUREMENT_INPUT_GOODS: [] }, resolveFit: () => null,
    requirements: ctx.requests, nowMs: NOW });
  return logistics.buildOpportunities({ targets, pool: ctx.ledger.factionResources, access,
    catalog: ctx.catalog, routePlanner: ctx.planner, nowMs: NOW, state: ctx.eco,
    canHaulRoute: ctx.native.buildSourceReach?.(ctx.state,
      require(root + "livingTerritories").forAudit(ctx.state.corporateTerritories, { snapshot: true })) || reach(ctx), ...options });
}

// Owner decision, 21 October 2026 removed the former outside-home refusal.
// All this fixture's own stations are connected. Inject one unavailable route
// to retain #303's null-path exclusion and four-source refill assertions.
function withoutRoute(ctx, stationID) {
  return { ...ctx.planner, buildRouteSpec: (from, ...args) => Number(from.stationID) === Number(stationID)
    ? null : ctx.planner.buildRouteSpec(from, ...args) };
}
module.exports = { fixture, offers, reach, withoutRoute, NOW };
