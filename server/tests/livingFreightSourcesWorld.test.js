"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { fixture, offers, reach, withoutRoute } = require("./helpers/freightSources");

test("real freight offers prefer nearby modest stock and retain four nearest reachable sources", { skip }, () => {
  const ctx = fixture(), rows = offers(ctx);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].sourceStation.stationID, ctx.near.station.stationID);
  assert.ok(ctx.quantities.get(ctx.near.station.stationID) < ctx.quantities.get(ctx.far.station.stationID));
  const expected = ctx.reachable.slice().sort((a, b) => a.jumps - b.jumps ||
    ctx.quantities.get(b.station.stationID) - ctx.quantities.get(a.station.stationID) || a.station.stationID - b.station.stationID).slice(0, 4);
  assert.deepEqual(rows.map(row => row.sourceStation.stationID), expected.map(row => row.station.stationID));
  assert.ok(rows.every(row => row.sourceStation.stationID !== ctx.foreign.stationID));
  assert.ok(rows.every(row => row.factionID === ctx.factionID));
});

test("a rich real station with an unavailable gate path neither appears nor consumes a source place", { skip }, () => {
  const ctx = fixture();
  const unavailable = ctx.reachable[1];
  assert.ok(unavailable.route, "real authorized stock remains legal outside the old home-only policy");
  ctx.credit(unavailable, 10000000);
  const rows = offers(ctx, { routePlanner: withoutRoute(ctx, unavailable.station.stationID) });
  assert.equal(rows.length, 4, "four reachable sources still go forward");
  assert.ok(rows.every(row => row.sourceStation.stationID !== unavailable.station.stationID));
  assert.equal(rows[0].sourceStation.stationID, ctx.near.station.stationID);
});

test("equal-distance real sources rank by lendable quantity, then station ID", { skip }, () => {
  const ctx = fixture(), [first, second] = ctx.tie;
  const pool = ctx.ledger.factionResources;
  const current = pool.available(ctx.factionID, 34, first.station.stationID);
  const other = pool.available(ctx.factionID, 34, second.station.stationID);
  const richer = Math.max(current, other) + 1000;
  ctx.credit(second, richer - other);
  const subset = { ...pool, listBalances: () => pool.listBalances().filter(row =>
    [first.station.stationID, second.station.stationID].includes(row.stationID)) };
  let rows = offers(ctx, { pool: subset });
  assert.deepEqual(rows.map(row => row.sourceStation.stationID), [second.station.stationID, first.station.stationID]);
  ctx.credit(first, richer - current);
  rows = offers(ctx, { pool: subset });
  assert.deepEqual(rows.map(row => row.sourceStation.stationID), [first.station.stationID, second.station.stationID]);
});

test("real source selection reuses route and territory answers across goods and 5,000 equivalent crews", { skip }, () => {
  const ctx = fixture(), rows = ctx.reachable.slice(0, 6);
  for (const row of rows) ctx.credit(row, 2000, 35);
  ctx.requests.push({ ...ctx.requests[0], typeID: 35 });
  const counts = { routes: 0, permissions: 0 };
  const original = ctx.flight;
  ctx.state.flights = Object.fromEntries(Array.from({ length: 5000 }, (_, i) =>
    [`source-crew-${i}`, { ...original, flightID: `source-crew-${i}` }]));
  const canHaulRoute = reach(ctx, counts);
  const routePlanner = { ...ctx.planner, buildRouteSpec(...args) {
    counts.routes++; return ctx.planner.buildRouteSpec(...args);
  } };
  const offered = offers(ctx, { routePlanner, canHaulRoute });
  assert.equal(offered.filter(row => row.good.typeID === 34).length, 4);
  assert.equal(offered.filter(row => row.good.typeID === 35).length, 4);
  assert.equal(counts.routes, ctx.reachable.length, "one route lookup per station pair, shared across goods");
  assert.equal(counts.permissions, ctx.reachable.length, "one permission check per pair, shared across equivalent crews");
});

test("native cargo profile and base permission refusals remove physically connected rich sources", { skip }, () => {
  const ctx = fixture();
  assert.equal(offers(ctx).length, 4);
  const profile = ctx.flight.logisticsProfile;
  ctx.flight.logisticsProfile = { ...profile, logisticsClass: "unsupported" };
  assert.deepEqual(offers(ctx), [], "no existing crew has a supported cargo profile");
  ctx.flight.logisticsProfile = profile;
  ctx.flight.operationalBaseStationID = -1;
  assert.deepEqual(offers(ctx), [], "a crew without an authorized base grants no reach");
});
