"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining, industry, defence] = EMPLOYERS;
function harness(overrides = {}) {
  const cache = new Map(); let disk = new Map(), failFlush = false, failWrite = "";
  const authorizedStations = new Set([10, 20, 30]);
  const copy = value => value == null ? value : structuredClone(value);
  const options = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { if (id === failWrite) return false; cache.set(id, copy(value)); return true; },
    remove: id => { cache.delete(id); return true; },
    flush: () => { if (failFlush) throw Error("disk unavailable"); disk = new Map([...cache].map(([k, v]) => [k, copy(v)])); },
    authorize: (employer, station) => employer.factionID === mining.factionID && authorizedStations.has(station),
    ...overrides,
  };
  return { pool: createFactionResources(options), cache,
    restart() { cache.clear(); for (const [id, row] of disk) cache.set(id, copy(row)); return createFactionResources(options); },
    setAuthorizedStation(station, allowed) { if (allowed) authorizedStations.add(station); else authorizedStations.delete(station); },
    failFlush: value => { failFlush = value; }, failWrite: value => { failWrite = value; } };
}
const cargo = { corporationID: mining.corporationID, stationID: 10, token: "ore-delivery", items: [{ typeID: 1, quantity: 10 }] };

test("cancelling a transfer refunds only its receipted source, once across a restart and lost flush reply", () => {
  const h = harness(); h.pool.credit(cargo);
  const trip = { ...cargo, token: "cancel-trip", destinationStationID: 20, reason: "legacy-freight-assignment-without-hauler" };
  h.pool.transfer(trip);
  assert.equal(h.pool.available(mining.factionID, 1, 10), 0);
  h.failFlush(true);
  assert.throws(() => h.pool.cancelTransfer(trip), /disk unavailable/);
  h.failFlush(false);
  const retry = h.pool.cancelTransfer(trip);
  assert.equal(retry.success, true); assert.equal(retry.replayed, true);
  assert.ok(retry.receipt.receiptID);
  const pool = h.restart(), replay = pool.cancelTransfer(trip);
  assert.equal(replay.receipt.receiptID, retry.receipt.receiptID);
  assert.equal(pool.available(mining.factionID, 1, 10), 10);
  assert.equal(pool.available(mining.factionID, 1, 20), 0);
  assert.equal(pool.settleTransfer({ ...trip, delivered: true }).success, false);
});

test("transfer cancellation rejects mismatches, issued fits and delivered cargo without crediting anything", () => {
  const h = harness(); h.pool.credit(cargo);
  const trip = { ...cargo, token: "exact-trip", destinationStationID: 20 };
  h.pool.transfer(trip);
  assert.throws(() => h.pool.cancelTransfer({ ...trip, items: [{ typeID: 1, quantity: 11 }] }), /CANCELLATION_MISMATCH/);
  assert.throws(() => h.pool.cancelTransfer({ ...trip, stationID: 30 }), /CANCELLATION_MISMATCH/);
  h.pool.settleTransfer({ ...trip, delivered: true });
  assert.equal(h.pool.cancelTransfer(trip).success, false);
  assert.equal(h.pool.available(mining.factionID, 1, 10), 0);
  assert.equal(h.pool.available(mining.factionID, 1, 20), 10);
  const fit = { ...cargo, token: "fit", stationID: 20, shipTypeID: 1, actorID: "pilot" };
  h.pool.reserve(fit); h.pool.issue(fit);
  assert.throws(() => h.pool.cancelTransfer(fit), /CANCELLATION_MISMATCH/);
  assert.equal(h.pool.available(mining.factionID, 1, 20), 0);
});

test("retention preflight shares credit authorization and observes revocation immediately", () => {
  const h = harness();
  assert.equal(h.pool.canCreditAt(cargo.corporationID, "10"), true);
  h.setAuthorizedStation(10, false);
  assert.equal(h.pool.canCreditAt(cargo.corporationID, 10), false);
  assert.throws(() => h.pool.credit(cargo), /FACTION_BASE_UNAUTHORIZED/);
  assert.equal(h.pool.canCreditAt(0, 10), false);
  h.setAuthorizedStation(10, true);
  assert.equal(h.pool.canCreditAt(cargo.corporationID, 10), true);
  h.pool.credit(cargo);
  assert.equal(h.pool.available(mining.factionID, 1, 10), 10);
});

test("old global stock moves once to headquarters without increasing total inventory", () => {
  const h = harness();
  h.cache.set(`/factionBalancesByID/${mining.factionID}:1`, { factionID: mining.factionID, typeID: 1, available: 12 });
  h.pool.importDeployments();
  const pool = h.restart(); pool.importDeployments();
  assert.equal(pool.available(mining.factionID, 1), 12);
  assert.equal(pool.available(mining.factionID, 1, mining.registeredStationID), 12);
  assert.equal(pool.available(mining.factionID, 1, 20), 0);
  assert.equal(pool.listBalances().length, 1);
  pool.credit(cargo);
  assert.equal(h.cache.get(`/factionBalancesByID/${mining.factionID}:1`).migrationStationID, mining.registeredStationID);
});

test("hull losses count once at their issuing base and expire after 24 hourly buckets", () => {
  const h = harness(); h.pool.credit(cargo);
  const fit = { ...cargo, token: "issued", shipTypeID: 1, actorID: "pilot", items: [{ typeID: 1, quantity: 1 }], nowMs: 36000000 };
  h.pool.reserve(fit); h.pool.issue(fit); h.pool.lose(fit); h.pool.lose(fit);
  const pool = h.restart();
  assert.equal(pool.recentLosses(mining.factionID, 10, fit.nowMs), 1);
  assert.equal(pool.recentLosses(mining.factionID, 20, fit.nowMs), 0);
  assert.equal(pool.recentLosses(mining.factionID, 10, fit.nowMs + 24 * 3600000), 0);
});

test("an issued fit returns to its employer after its former base loses authorization", () => {
  const h = harness(); h.pool.credit(cargo);
  const fit = { ...cargo, token: "old-base-fit", shipTypeID: 1, actorID: "pilot",
    items: [{ typeID: 1, quantity: 1 }] };
  h.pool.reserve(fit); h.pool.issue(fit);
  h.setAuthorizedStation(10, false);

  assert.throws(() => h.pool.reserve({ ...fit, token: "new-draw", actorID: "new-pilot" }), /BASE_UNAUTHORIZED/);
  const returned = h.pool.returnFit(fit);
  assert.equal(returned.success, true);
  assert.match(returned.receipt.receiptID, /^LFR-/);
  assert.equal(h.pool.available(mining.factionID, 1, 10), 10);
  assert.deepEqual(h.pool.getHull(mining.corporationID, 1), {
    corporationID: mining.corporationID, factionID: mining.factionID, shipTypeID: 1,
    issued: 0, lost: 0, returned: 1, skillTier: "",
  });

  const restarted = h.restart();
  const replay = restarted.returnFit(fit);
  assert.equal(replay.success, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.receipt.receiptID, returned.receipt.receiptID);
  assert.equal(restarted.available(mining.factionID, 1, 10), 10);
  assert.equal(restarted.getHull(mining.corporationID, 1).returned, 1);
});

test("faction custody returns only the surviving issued package", () => {
  const h = harness();
  const issuedItems = [
    { typeID: 1, quantity: 1 },
    { typeID: 2, quantity: 4 },
    { typeID: 3, quantity: 20 },
    { typeID: 4, quantity: 5 },
  ];
  h.pool.credit({ ...cargo, token: "partial-supply", items: issuedItems });
  const fit = {
    ...cargo,
    token: "partial-fit",
    actorID: "partial-pilot",
    shipTypeID: 1,
    items: issuedItems,
  };
  h.pool.reserve(fit);
  h.pool.issue(fit);
  const remainingItems = [
    { typeID: 1, quantity: 1 },
    { typeID: 2, quantity: 3 },
    { typeID: 3, quantity: 7 },
    { typeID: 4, quantity: 2 },
  ];
  const returned = h.pool.returnFit({
    ...fit,
    operationID: "allocation-retirement:2:1000:flight-2",
    allocationRevision: 2,
    flightID: "flight-2",
    remainingItems,
  });
  assert.equal(returned.success, true);
  assert.deepEqual(returned.receipt.items, remainingItems);
  assert.deepEqual(returned.receipt.missingItems, [
    { typeID: 2, quantity: 1 },
    { typeID: 3, quantity: 13 },
    { typeID: 4, quantity: 3 },
  ]);
  assert.equal(h.pool.available(mining.factionID, 2, 10), 3);
  assert.equal(h.pool.available(mining.factionID, 3, 10), 7);
  assert.equal(h.pool.available(mining.factionID, 4, 10), 2);
});

test("a fit's return needs its surviving hull, and a destroyed hull settles as a loss instead", () => {
  const h = harness();
  const issuedItems = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 4 }];
  h.pool.credit({ ...cargo, token: "hull-supply", items: issuedItems });
  const fit = { ...cargo, token: "hull-fit", actorID: "pilot", shipTypeID: 1, items: issuedItems };
  h.pool.reserve(fit); h.pool.issue(fit);
  const availableBefore = h.pool.available(mining.factionID, 2, 10);
  assert.throws(() => h.pool.returnFit({ ...fit, remainingItems: [{ typeID: 2, quantity: 4 }] }),
    /FACTION_RETURNED_HULL_REQUIRED/);
  assert.equal(h.pool.available(mining.factionID, 2, 10), availableBefore);
  assert.equal(h.pool.getOperation(mining.corporationID, "hull-fit").status, "issued");
  assert.equal(h.pool.lose(fit).success, true);
  assert.equal(h.pool.getHull(mining.corporationID, 1).returned, 0);
  assert.equal(h.pool.getHull(mining.corporationID, 1).lost, 1);
});

test("a custody package with no ship type cannot be returned", () => {
  const h = harness();
  h.pool.credit({ ...cargo, token: "bare-supply" });
  const bare = { ...cargo, token: "bare-package", actorID: "pilot" };
  h.pool.reserve(bare); h.pool.issue(bare);
  const availableBefore = h.pool.available(mining.factionID, 1, 10);
  assert.throws(() => h.pool.returnFit(bare), /FACTION_RETURNED_HULL_REQUIRED/);
  assert.equal(h.pool.available(mining.factionID, 1, 10), availableBefore);
  assert.equal(h.pool.getOperation(mining.corporationID, "bare-package").status, "issued");
});

test("departure writes stay small with a large custody history and receipt history stays bounded", () => {
  const rows = new Map(); let writes = [], flushes = 0;
  const pool = createFactionResources({ read: id => rows.get(id),
    write: (id, row) => { rows.set(id, row); writes.push([id, row]); return true; },
    remove: id => { rows.delete(id); return true; }, flush: () => { flushes++; }, authorize: () => true });
  pool.credit(cargo);
  const before = writes.length;
  for (let i = 0; i < 10000; i++) rows.set(`/factionCustodyByID/history-${i}`, { token: `old-${i}`, status: "lost" });
  for (let i = 0; i < 1000; i++) rows.set(`/factionReceiptsByID/${mining.factionID}:${i}`, { serial: i });
  rows.set(`/factionReceiptSerial/${mining.factionID}`, 999);
  writes = []; flushes = 0;
  pool.reserve({ ...cargo, token: "departure" });
  assert.equal(writes.length, before);
  assert.equal(flushes, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(writes)) < 2000);
  assert.equal([...rows.keys()].filter(k => k.startsWith("/factionReceiptsByID/")).length, 1000);
});

test("distant sister employers need delivery before spending stock, including after restart", () => {
  const h = harness(); h.pool.credit(cargo);
  const production = { ...cargo, corporationID: industry.corporationID, stationID: 20, token: "factory" };
  assert.throws(() => h.pool.reserve(production), /STOCK_UNAVAILABLE/);
  const oreTrip = { ...cargo, token: "ore-trip", destinationStationID: 20 };
  h.pool.transfer(oreTrip);
  assert.throws(() => h.pool.reserve(production), /STOCK_UNAVAILABLE/);
  h.pool.settleTransfer({ ...oreTrip, delivered: true });
  h.pool.reserve(production);
  let pool = h.restart();
  assert.equal(pool.available(mining.factionID, 1), 0);
  assert.throws(() => pool.reserve({ ...production, stationID: 30, token: "other-factory" }), /STOCK_UNAVAILABLE/);
  pool.consume(production); pool.credit(cargo);
  assert.equal(pool.available(mining.factionID, 1), 0);
  pool.credit({ ...production, token: "factory-output", items: [{ typeID: 2, quantity: 1 }] });
  const fit = { corporationID: defence.corporationID, stationID: 30, token: "flight", items: [{ typeID: 2, quantity: 1 }] };
  assert.throws(() => pool.reserve(fit), /STOCK_UNAVAILABLE/);
  const productTrip = { ...production, token: "product-trip", items: fit.items, destinationStationID: 30 };
  pool.transfer(productTrip);
  pool.settleTransfer({ ...productTrip, delivered: true });
  pool.reserve(fit); pool.issue(fit);
  pool = h.restart(); pool.lose(fit); pool.lose(fit);
  assert.equal(pool.available(mining.factionID, 2), 0);
  assert.equal(pool.returnFit(fit).success, false);
});

test("pilot grants add once to the faction pool at each base without copying stock across corporations", () => {
  const h = harness();
  const { createFactionDeployment } = require("../src/space/npc/ambientTraffic/livingFactionDeployment");
  const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const access = { authorize: (employer, stationID) => employer.factionID === mining.factionID && [10, 20].includes(stationID),
    stations: () => [], configure: () => {} };
  const rows = new Map();
  const deployments = createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback,
    write: (key, value) => (rows.set(key, structuredClone(value)), true),
    faction: createFactionDeployment(h.pool, access) });
  let complete = false;
  const ledger = { deployments, factionResources: h.pool, factionAccess: access,
    isGenesisComplete: () => complete, markGenesisComplete: () => { complete = true; } };
  const fit = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 2 },
    { typeID: 3, quantity: 100 }, { typeID: 4, quantity: 1 }, { typeID: 5, quantity: 2 }];
  const actor = (id, corporationID, homeStationID) => ({ actorID: id, corporationID,
    homeStationID, shipTypeID: 1, doctrineID: "test", fit });
  const actors = { a: actor("a", mining.corporationID, 10),
    b: actor("b", defence.corporationID, 10),
    c: actor("c", industry.corporationID, 20) };
  const supply = createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: pilot => ({ items: pilot.fit }), getReserveDepth: () => 2,
    getSkillTier: () => "", markActorDirty: () => {} });
  supply.initialize({ actors }, 100);
  assert.equal(h.pool.available(mining.factionID, 1, 10), 4);
  assert.equal(h.pool.available(mining.factionID, 2, 10), 8);
  assert.equal(h.pool.available(mining.factionID, 1, 20), 2);
  assert.equal(h.pool.available(mining.factionID, 2, 20), 4);
  assert.equal(h.pool.available(mining.factionID, 1), 6);
  assert.equal(h.pool.getOperation(mining.corporationID, "pilot-genesis:a").actorID, "a");
  assert.equal(h.pool.getOperation(defence.corporationID, "pilot-genesis:b").actorID, "b");
  assert.equal(h.pool.getOperation(industry.corporationID, "pilot-genesis:c").actorID, "c");
  supply.initialize({ actors }, 200);
  assert.equal(h.pool.available(mining.factionID, 1, 10), 4);
  assert.equal(h.pool.available(mining.factionID, 1, 20), 2);
  assert.equal(supply.draw(actor("other-base", industry.corporationID, 20), 1,
    { stationID: 30 }), "refused");
  assert.equal(supply.draw(actor("foreign", EMPLOYERS[5].corporationID, 10), 1), "refused");
  assert.equal(h.pool.available(mining.factionID, 1, 10), 4);
});

test("supply audit reports exact complete-fit shortages and source blockers at each station", () => {
  const h = harness();
  const { auditDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupplyAudit");
  const foreign = EMPLOYERS.find(row => row.factionID !== mining.factionID);
  h.pool.credit({ corporationID: mining.corporationID, stationID: 20, token: "one-fit",
    items: [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }] });
  h.pool.credit({ corporationID: industry.corporationID, stationID: 30, token: "remote-hull",
    items: [{ typeID: 1, quantity: 1 }] });
  h.cache.set(`/factionBalancesByID/${foreign.factionID}:20:3`,
    { factionID: foreign.factionID, stationID: 20, typeID: 3, available: 99 });
  const actors = {
    a: { actorID: "a", corporationID: mining.corporationID, homeStationID: 20,
      shipTypeID: 1, stockDrawn: true, fit: [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }] },
    b: { actorID: "b", corporationID: defence.corporationID, homeStationID: 20,
      shipTypeID: 1, stockDrawn: true, fit: [{ typeID: 1, quantity: 1 }, { typeID: 3, quantity: 4 }] },
    c: { actorID: "c", corporationID: defence.corporationID, homeStationID: 30,
      shipTypeID: 1, stockDrawn: false, fit: [{ typeID: 1, quantity: 1 }, { typeID: 3, quantity: 4 }] },
  };
  const rows = auditDeploymentSupply({ actors, pool: h.pool, resolveFit: actor => ({ items: actor.fit }),
    catalog: { getGood: typeID => typeID === 3 ? null : { typeID } } });
  const local = rows.find(row => row.stationID === 20 && row.factionID === mining.factionID);
  assert.equal(local.pilots, 2);
  assert.deepEqual(local.targets.map(row => [row.typeID, row.quantity, row.available]),
    [[1, 4, 1], [2, 6, 3], [3, 8, 0]]);
  assert.equal(local.pendingCompleteFits.length, 3);
  assert.deepEqual(local.pendingCompleteFits[0].missing, [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }]);
  assert.equal(local.sourceBlockers.find(row => row.typeID === 1).code, "REMOTE_STOCK_REQUIRES_TRAVEL_OR_HAULER");
  assert.equal(local.sourceBlockers.find(row => row.typeID === 3).code, "UNMODELED_SUPPLY_ITEM");
  assert.ok(local.pendingCompleteFits.some(row => row.actorID === "b" && row.missing.some(item => item.typeID === 3)));
  assert.equal(rows.find(row => row.stationID === 30).targets[0].quantity, 3);
});

test("a faction growth grant survives fit, base and depth changes across restart", () => {
  const h = harness();
  const { createFactionDeployment } = require("../src/space/npc/ambientTraffic/livingFactionDeployment");
  const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const allowed = new Set([10, 20]);
  const access = { authorize: (employer, stationID) => employer.factionID === mining.factionID && allowed.has(stationID),
    stations: () => [], configure: () => {} };
  const rows = new Map();
  let pool = h.pool, depth = 2;
  const createStock = () => createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback,
    write: (key, value) => (rows.set(key, structuredClone(value)), true),
    faction: createFactionDeployment(pool, access) });
  const ledger = { deployments: createStock(), factionResources: pool, factionAccess: access,
    isGenesisComplete: () => true, markGenesisComplete: () => {} };
  const original = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }];
  const fallback = [{ typeID: 9, quantity: 1 }, { typeID: 10, quantity: 2 }];
  const actor = { actorID: "growth-faction-replay", corporationID: mining.corporationID,
    homeStationID: 10, shipTypeID: 1, doctrineID: "original", fitItems: original,
    stockGrantEligible: true };
  const create = () => createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: pilot => ({ items: pilot.fitItems }), getReserveDepth: () => depth,
    getSkillTier: () => "", markActorDirty: () => {} });
  create().initialize({ actors: { [actor.actorID]: actor } }, 100);
  const token = `pilot-genesis:${actor.actorID}`;
  const grant = pool.getOperation(actor.corporationID, token);
  create().lose(actor, 150);
  pool.credit({ corporationID: actor.corporationID, stationID: 20,
    token: "paid-faction-fallback", items: fallback });
  Object.assign(actor, { homeStationID: 20, shipTypeID: 9, doctrineID: "fallback", fitItems: fallback });
  assert.equal(create().draw(actor, 9, { stationID: 20, nowMs: 160 }), "drawn");
  pool = h.restart(); ledger.factionResources = pool; ledger.deployments = createStock();
  h.setAuthorizedStation(10, false); allowed.delete(10); depth = 3;
  assert.doesNotThrow(() => create().initialize({ actors: { [actor.actorID]: actor } }, 200));
  assert.deepEqual(pool.getOperation(actor.corporationID, token), grant);
  assert.equal(pool.available(mining.factionID, 1, 10), 2);
  assert.equal(pool.available(mining.factionID, 9, 20), 0);
  assert.equal(create().canDepart([actor]), true);
  assert.equal(create().draw(actor, 9, { stationID: 10, nowMs: 210 }), "refused",
    "historical grant replay must not authorize a current issue at a revoked base");
  actor.fitItems = original;
  assert.equal(create().canDepart([actor]), false, "current issued fit still controls departure");
});

test("an interrupted faction growth grant retries without a second grant", () => {
  const h = harness();
  const { createFactionDeployment } = require("../src/space/npc/ambientTraffic/livingFactionDeployment");
  const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const access = { authorize: (employer, stationID) => employer.factionID === mining.factionID && stationID === 10,
    stations: () => [], configure: () => {} };
  const rows = new Map(); let pool = h.pool;
  const ledger = { factionResources: pool, factionAccess: access,
    isGenesisComplete: () => true, markGenesisComplete: () => {} };
  const createStock = () => createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback,
    write: (key, value) => (rows.set(key, structuredClone(value)), true),
    faction: createFactionDeployment(pool, access) });
  ledger.deployments = createStock();
  const actor = { actorID: "interrupted-growth", corporationID: mining.corporationID,
    homeStationID: 10, shipTypeID: 1, doctrineID: "test", stockGrantEligible: true };
  const create = () => createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items: [{ typeID: 1, quantity: 1 }] }), getReserveDepth: () => 2,
    getSkillTier: () => "", markActorDirty: () => {} });
  h.failFlush(true);
  assert.throws(() => create().initialize({ actors: { [actor.actorID]: actor } }, 100), /disk unavailable/);
  assert.equal(actor.stockReservationID, undefined);
  assert.equal(actor.stockDrawn, undefined);
  h.failFlush(false);
  assert.doesNotThrow(() => create().initialize({ actors: { [actor.actorID]: actor } }, 200));
  assert.equal(pool.available(mining.factionID, 1, 10), 2);
  assert.equal(actor.stockDrawn, true);
  pool = h.restart(); ledger.factionResources = pool; ledger.deployments = createStock();
  assert.doesNotThrow(() => create().initialize({ actors: { [actor.actorID]: actor } }, 300));
  assert.equal(pool.available(mining.factionID, 1, 10), 2);
  assert.equal(pool.listReceipts().filter(row => row.token === `pilot-genesis:${actor.actorID}`).length, 1);
});

test("physical transfers leave availability until delivered, and a loss cannot be delivered", () => {
  const h = harness(); h.pool.credit(cargo);
  const trip = { ...cargo, token: "trip", destinationStationID: 20 };
  h.pool.transfer(trip);
  const pool = h.restart(); assert.equal(pool.available(mining.factionID, 1), 0);
  pool.settleTransfer({ ...trip, delivered: false });
  assert.equal(pool.settleTransfer({ ...trip, delivered: true }).success, false);
  assert.equal(pool.available(mining.factionID, 1), 0);
});

test("permission and token collisions refuse without moving resources", () => {
  const h = harness(); h.pool.credit(cargo);
  assert.throws(() => h.pool.credit({ ...cargo, items: [{ typeID: 1, quantity: 11 }] }), /TOKEN_COLLISION/);
  assert.throws(() => h.pool.reserve({ ...cargo, token: "foreign", stationID: 99 }), /BASE_UNAUTHORIZED/);
  assert.throws(() => h.pool.reserve({ ...cargo, corporationID: 42 }), /IDENTITY_REQUIRED/);
  assert.equal(h.pool.available(mining.factionID, 1), 10);
});

test("failed multi-item reservation rolls back every balance", () => {
  const h = harness(); h.pool.credit(cargo);
  assert.throws(() => h.pool.reserve({ ...cargo, token: "fit", items: [{ typeID: 1, quantity: 3 }, { typeID: 2, quantity: 1 }] }), /STOCK_UNAVAILABLE/);
  assert.equal(h.pool.available(mining.factionID, 1), 10);
  assert.equal(h.restart().available(mining.factionID, 1), 10);
});

test("failed nested multi-item reservation cannot leave a partial outer debit", () => {
  const h = harness(); h.pool.credit(cargo);
  h.pool.transaction(() => {
    assert.throws(() => h.pool.reserve({
      ...cargo,
      token: "nested-fit",
      items: [{ typeID: 1, quantity: 3 }, { typeID: 2, quantity: 1 }],
    }), /STOCK_UNAVAILABLE/);
    h.pool.credit({
      ...cargo,
      token: "outer-continues",
      items: [{ typeID: 3, quantity: 1 }],
    });
  });
  assert.equal(h.pool.available(mining.factionID, 1), 10);
  assert.equal(h.pool.available(mining.factionID, 3), 1);
  const restarted = h.restart();
  assert.equal(restarted.available(mining.factionID, 1), 10);
  assert.equal(restarted.available(mining.factionID, 3), 1);
});

test("a failed durable fence cannot authorize a replay until the fence succeeds", () => {
  const h = harness(); h.failFlush(true);
  assert.throws(() => h.pool.credit(cargo), /disk unavailable/);
  assert.throws(() => h.pool.credit(cargo), /disk unavailable/);
  assert.throws(() => h.pool.getOperation(cargo.corporationID, cargo.token), /disk unavailable/);
  h.failFlush(false); assert.equal(h.pool.credit(cargo).replayed, true);
  assert.equal(h.restart().available(mining.factionID, 1), 10);
});

test("a failed row write restores earlier cached writes", () => {
  const h = harness(); h.pool.credit(cargo);
  h.failWrite(`/${"factionBalancesByID"}/${mining.factionID}:2`);
  assert.throws(() => h.pool.credit({ ...cargo, token: "two", items: [{ typeID: 1, quantity: 3 }, { typeID: 2, quantity: 1 }] }), /WRITE_FAILED/);
  assert.equal(h.pool.available(mining.factionID, 1), 10);
});

test("existing specialized deployment balances and issued custody import once", () => {
  const h = harness();
  const op = { status: "issued", stationID: 10, actorID: "pilot", shipTypeID: 1,
    items: [{ typeID: 1, quantity: 1 }], fingerprint: JSON.stringify(["reserve", 10, "pilot", 1, [{ typeID: 1, quantity: 1 }]]) };
  h.cache.set(`/deploymentsByCorporationID/${mining.corporationID}`, { corporationID: mining.corporationID,
    bases: { 10: { 1: 3 }, 20: { 1: 4 } }, operations: { old: op }, hulls: { 1: { issued: 1, lost: 0, returned: 0 } } });
  h.pool.importDeployments();
  const pool = h.restart(); pool.importDeployments();
  assert.equal(pool.available(mining.factionID, 1), 7);
  assert.equal(pool.getOperation(mining.corporationID, "old").status, "issued");
  pool.returnFit({ corporationID: mining.corporationID, stationID: 20, token: "old" });
  assert.equal(pool.available(mining.factionID, 1), 8);
});

test("mining, industry and defence use the actual economy and deployment adapters", async () => {
  const h = harness();
  const access = { authorize: (e, s) => [10, 20, 30].includes(s), stations: () => [],
    atStation: s => s === 20 ? industry : null };
  const { createFactionEconomy } = require("../src/space/npc/ambientTraffic/livingFactionEconomy");
  const { createFactionDeployment } = require("../src/space/npc/ambientTraffic/livingFactionDeployment");
  let marketCalls = 0;
  const economy = createFactionEconomy({ ledger: { factionResources: h.pool, factionAccess: access },
    catalog: {}, getStockRow: () => ({ quantity: 0 }), adjustStock: () => { marketCalls++; } });
  const deposit = { corporationID: mining.corporationID, station: { stationID: 10 }, good: { typeID: 1 },
    deltaQuantity: 10, adjustmentID: "deposit" };
  assert.equal(economy.adjustStock(deposit).success, true);
  const inputs = { corporationID: industry.corporationID, station: { stationID: 20 }, good: { typeID: 1 },
    deltaQuantity: -10, adjustmentID: "inputs" };
  assert.equal(economy.getStockRow(new Map(), 20, 1).quantity, 0);
  assert.equal(economy.adjustStock(inputs).success, false);
  const trip = { ...cargo, token: "raw-ore-haul", destinationStationID: 20 };
  h.pool.transfer(trip);
  h.pool.settleTransfer({ ...trip, delivered: true });
  assert.equal(economy.getStockRow(new Map(), 20, 1).quantity, 10);
  assert.equal(economy.adjustStock(inputs).success, true);
  assert.equal(economy.adjustStock(inputs).success, true);
  assert.equal(economy.getCommittedQuantity("inputs", industry.corporationID, 1), 10);
  assert.equal(economy.adjustStock({ ...inputs, good: { typeID: 2 }, deltaQuantity: 1, adjustmentID: "output" }).success, true);
  const ships = createFactionDeployment(h.pool, access);
  const fit = { corporationID: defence.corporationID, stationID: 30, token: "draw", actorID: "pilot", shipTypeID: 2,
    items: [{ typeID: 2, quantity: 1 }] };
  assert.equal(ships.reserve(fit).success, false);
  const productTrip = { ...trip, corporationID: industry.corporationID, stationID: 20,
    destinationStationID: 30, token: "product-haul", items: fit.items };
  h.pool.transfer(productTrip);
  h.pool.settleTransfer({ ...productTrip, delivered: true });
  assert.equal(ships.reserve(fit).success, true); assert.equal(ships.settle(fit, "issued").success, true);
  assert.equal(ships.reserve({ ...fit, token: "second", actorID: "other" }).success, false);
  assert.equal(marketCalls, 0);
});

test("market custody resumes after withdrawal without crediting it twice", async () => {
  const h = harness();
  const intent = h.pool.prepareIntake({ corporationID: industry.corporationID, stationID: 20,
    items: [{ typeID: 1, quantity: 7 }] });
  const { processIntake } = require("../src/space/npc/ambientTraffic/livingFactionMarketIntake");
  let physical = 7, withdrawn = false, loseResponse = true;
  const dependencies = { state: {}, ledger: { factionResources: h.pool, factionAccess: { stations: () => [] } },
    catalog: { getStation: () => ({ stationID: 20 }), getGood: () => ({ typeID: 1 }) },
    stockMap: new Map(), getStockRow: () => ({ quantity: physical }), nowMs: 100,
    adjustStock: async () => {
      if (!withdrawn) { physical -= 7; withdrawn = true; }
      if (loseResponse) return { success: false };
      return { success: true };
    } };
  await processIntake(dependencies);
  assert.equal(physical, 0); assert.equal(h.pool.available(mining.factionID, 1), 0);
  dependencies.ledger.factionResources = h.restart(); loseResponse = false;
  await processIntake(dependencies);
  assert.equal(dependencies.ledger.factionResources.available(mining.factionID, 1), 7);
  assert.deepEqual(dependencies.ledger.factionResources.pendingIntakes(), {});
  dependencies.ledger.factionResources.creditIntake(intent);
  assert.equal(dependencies.ledger.factionResources.available(mining.factionID, 1), 7);
});

test("finite mode recovers an old intake but refuses a new unpaid withdrawal", async () => {
  const h = harness();
  h.pool.prepareIntake({ corporationID: industry.corporationID, stationID: 20,
    items: [{ typeID: 1, quantity: 7 }] });
  const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/13-factionMarketIntake");
  let withdrawals = 0;
  const port = { runtimeState: {}, stationTradingEnabled: () => true,
    getCorporationStockLedger: () => ({ factionResources: h.pool,
      factionAccess: { stations: () => [{ corporationID: industry.corporationID, factionID: industry.factionID, stationID: 20 }] } }),
    catalog: { getStation: () => ({ stationID: 20 }), getGood: () => ({ typeID: 1 }),
      PROCUREMENT_INPUT_GOODS: [{ typeID: 1 }], getTargetQuantity: () => 100 },
    getStockRow: () => ({ quantity: 100 }),
    adjustStock: async () => { withdrawals++; return { success: true }; } };
  const context = { port, pass: { get: () => new Map() }, nowMs: 100 };
  await stage.run(context);
  await stage.run(context);
  assert.equal(withdrawals, 1);
  assert.equal(h.pool.available(industry.factionID, 1, 20), 7);
  assert.deepEqual(h.pool.pendingIntakes(), {});
});

test("a native inventory grant resumes without duplicating issued faction materials", () => {
  const h = harness(); h.pool.credit({ ...cargo, stationID: 20 });
  const { issueInventory } = require("../src/space/npc/ambientTraffic/livingFactionInventory");
  let physical = 0, granted = false, loseResponse = true;
  const details = { pool: h.pool, corporationID: industry.corporationID, stationID: 20,
    locationID: 200, flagID: 116, token: "factory-materials", items: cargo.items,
    itemStore: { grantItemsToOwnerLocationIdempotent(owner, location, flag, items, options) {
      assert.equal(items[0].itemType, 1); assert.equal(options.receiptKey, "factory-materials");
      if (!granted) { physical += items[0].quantity; granted = true; }
      return { success: !loseResponse, durable: !loseResponse };
    } } };
  assert.equal(issueInventory(details).success, false);
  assert.equal(physical, 10); assert.equal(h.pool.available(mining.factionID, 1), 0);
  details.pool = h.restart(); loseResponse = false;
  assert.equal(issueInventory(details).success, true);
  assert.equal(issueInventory(details).replayed, true);
  assert.equal(physical, 10); assert.equal(details.pool.available(mining.factionID, 1), 0);
  assert.throws(() => issueInventory({ ...details, locationID: 201 }), /CUSTODY_COLLISION/);
});

const COLLISION = "seed stock adjustment id was already used for a different station or type";
const intakeModule = require("../src/space/npc/ambientTraffic/livingFactionMarketIntake");
const { CONFLICT_STATUS } = require("../src/space/npc/ambientTraffic/livingEconomyStockAdjustmentIdentity");

// One industry base wanting one good, so the procurement loop has somewhere to
// go the moment the pending set stops holding it back.
function intakeHarness(h, adjustStock) {
  return { state: {}, nowMs: 100, stockMap: new Map(), adjustStock,
    ledger: { factionResources: h.pool, factionAccess: { stations: () => [
      { stationID: 20, factionID: mining.factionID, corporationID: industry.corporationID }] } },
    catalog: { getStation: id => ({ stationID: id }), getGood: typeID => ({ typeID }),
      PROCUREMENT_INPUT_GOODS: [{ typeID: 1 }], getTargetQuantity: () => 5 },
    getStockRow: () => ({ quantity: 50 }) };
}

test("a spent intake token salts, then quarantines without granting new stock", async () => {
  const h = harness();
  const wedged = h.pool.prepareIntake({ corporationID: industry.corporationID, stationID: 20,
    items: [{ typeID: 1, quantity: 7 }], nowMs: 1 });
  const seen = [];
  const deps = intakeHarness(h, async ({ adjustmentID }) => {
    seen.push(adjustmentID);
    // The daemon refuses this intake's identity forever, whatever the salt.
    if (adjustmentID.startsWith(wedged.token)) return { success: false, error: new Error(COLLISION) };
    return { success: true };
  });

  // Each pulse re-mints the adjustment ID rather than replaying the spent one.
  for (let i = 0; i < intakeModule.INTAKE_COLLISION_SALT_LIMIT; i++) await processIntakeOnce(deps);
  assert.deepEqual(seen, [wedged.token, `${wedged.token}:r:1`, `${wedged.token}:r:2`]);
  assert.equal(new Set(seen).size, seen.length);

  // Past the ceiling it is quarantined; an unpaid public seed must not be
  // withdrawn into faction custody as a replacement.
  await processIntakeOnce(deps);
  const quarantined = h.pool.pendingIntakes()[wedged.token];
  assert.equal(quarantined.status, CONFLICT_STATUS);
  assert.match(quarantined.lastError, /already used/);
  assert.equal(h.pool.available(mining.factionID, 1), 0);

  // And it is never handed to the daemon again.
  const afterQuarantine = seen.length;
  await processIntakeOnce(deps);
  assert.ok(!seen.slice(afterQuarantine).some(id => id.startsWith(wedged.token)),
    "a quarantined intake must not be retried");

  // Survives a restart: the quarantine is persisted, not in-memory.
  deps.ledger.factionResources = h.restart();
  assert.equal(deps.ledger.factionResources.pendingIntakes()[wedged.token].status, CONFLICT_STATUS);
});

test("a daemon outage retries the intake token unchanged", async () => {
  const h = harness();
  const intent = h.pool.prepareIntake({ corporationID: industry.corporationID, stationID: 20,
    items: [{ typeID: 1, quantity: 7 }], nowMs: 1 });
  const seen = [];
  let offline = true;
  const deps = intakeHarness(h, async ({ adjustmentID }) => {
    seen.push(adjustmentID);
    return offline ? { success: false, error: new Error("connect ECONNREFUSED 127.0.0.1:40111") } : { success: true };
  });
  await processIntakeOnce(deps); await processIntakeOnce(deps);
  assert.deepEqual(seen, [intent.token, intent.token], "a transient failure must not burn a salt");
  const stored = h.pool.pendingIntakes()[intent.token];
  assert.equal(stored.adjustmentCollisionEpoch, undefined);
  assert.notEqual(stored.status, CONFLICT_STATUS);
  offline = false;
  await processIntakeOnce(deps);
  assert.equal(h.pool.pendingIntakes()[intent.token], undefined);
  assert.equal(h.pool.available(mining.factionID, 1), 7);
});

test("a serial re-issued after a store rollback mints a different token", () => {
  const h = harness();
  const details = { corporationID: industry.corporationID, stationID: 20, items: [{ typeID: 1, quantity: 7 }] };
  const before = h.pool.prepareIntake({ ...details, nowMs: 1_000 });
  // The world is restored to a snapshot taken before that intake: the serial
  // counter goes back, the market daemon's committed receipts do not.
  const rolled = createFactionResources({ read: () => null, write: () => true, remove: () => true,
    flush: () => {}, authorize: () => true });
  const after = rolled.prepareIntake({ ...details, nowMs: 2_000 });
  assert.notEqual(after.token, before.token, "a rolled-back serial must not reproduce a spent token");
  assert.ok(before.token.startsWith(`faction-market:${mining.factionID}:1:`));
});

function processIntakeOnce(deps) {
  return intakeModule.processIntake(deps);
}

test("a refused source checkpoint leaves faction stock untouched", () => {
  const h = harness();
  const { createFactionEconomy } = require("../src/space/npc/ambientTraffic/livingFactionEconomy");
  const supply = createFactionEconomy({ ledger: { factionResources: h.pool, factionAccess: {} },
    catalog: {}, getStockRow: () => ({ quantity: 0 }),
    commitFactionSource: () => { throw Error("FACTION_SOURCE_CHECKPOINT_FAILED"); } });
  const result = supply.adjustStock({ corporationID: mining.corporationID, station: { stationID: 10 },
    good: { typeID: 1 }, deltaQuantity: 10, adjustmentID: "unsaved-source" });
  assert.equal(result.success, false);
  assert.equal(h.pool.available(mining.factionID, 1), 0);
});

test("mining drop-off custody survives restart and permits only real same-faction haul to a base", () => {
  const pirate = require('../src/space/npc/ambientTraffic/factionProductionOwners').getEmployer(1000157);
  const h = harness({ isMiningOre: id => id === 1230,
    authorize: (employer, station) => employer.factionID === pirate.factionID && station === 10 });
  const hold = { corporationID: pirate.corporationID, stationID: 99, arrivalStationID: 99,
    depositID: 'remote', token: 'pirate-ore:remote', items: [{ typeID: 1230, quantity: 400 }] };
  h.pool.holdMiningOre(hold);
  let pool = h.restart();
  assert.equal(pool.holdMiningOre(hold).replayed, true);
  assert.equal(pool.listMiningDropoffs()[0].available, 400);
  assert.equal(pool.available(pirate.factionID, 1230, 99), 0);
  for (const method of ['credit', 'reserve', 'transfer']) assert.throws(() => pool[method]({ ...hold,
    token: method, destinationStationID: 10 }), /BASE_UNAUTHORIZED/);
  assert.throws(() => pool.holdMiningOre({ ...hold, token: 'bad', depositID: 'bad', items: [{ typeID: 34, quantity: 1 }] }), /IDENTITY_INVALID/);
  assert.throws(() => pool.holdMiningOre({ ...hold, arrivalStationID: 98 }), /IDENTITY_INVALID/);
  const haul = { corporationID: pirate.corporationID, dropoffCorporationID: pirate.corporationID,
    stationID: 99, destinationStationID: 10, token: 'physical-haul', items: hold.items };
  assert.throws(() => pool.haulMiningOre({ ...haul, destinationStationID: 98 }), /BASE_UNAUTHORIZED/);
  assert.throws(() => pool.haulMiningOre({ ...haul, corporationID: mining.corporationID }), /BASE_UNAUTHORIZED/);
  pool.haulMiningOre(haul);
  pool = h.restart();
  assert.equal(pool.haulMiningOre(haul).replayed, true);
  assert.deepEqual(pool.listMiningDropoffs(), []);
  assert.equal(pool.available(pirate.factionID, 1230, 10), 0, 'departure cannot credit the factory');
  pool.settleTransfer({ ...haul, delivered: true });
  pool = h.restart(); pool.settleTransfer({ ...haul, delivered: true }); pool.holdMiningOre(hold);
  assert.equal(pool.available(pirate.factionID, 1230, 10), 400);
  assert.deepEqual(pool.listMiningDropoffs(), []);
  assert.equal(pool.canCreditAt(pirate.corporationID, 99), false);
});

test("drop-off custody retries flush loss and rejects a whole manifest before partial nested writes", () => {
  const pirate = require('../src/space/npc/ambientTraffic/factionProductionOwners').getEmployer(1000157);
  const h = harness({ isMiningOre: () => true, authorize: () => true });
  const hold = { corporationID: pirate.corporationID, stationID: 99, arrivalStationID: 99,
    depositID: 'fence', token: 'pirate-ore:fence', items: [{ typeID: 1230, quantity: 400 }] };
  h.failFlush(true);
  assert.throws(() => h.pool.holdMiningOre(hold), /disk unavailable/);
  h.failFlush(false);
  assert.equal(h.pool.holdMiningOre(hold).replayed, true);
  const pool = h.restart(); assert.equal(pool.listMiningDropoffs()[0].available, 400);
  h.cache.set(`/factionMiningDropoffsByID/${pirate.corporationID}:99:999`, { available: Number.MAX_SAFE_INTEGER });
  pool.transaction(() => {
    assert.throws(() => pool.holdMiningOre({ ...hold, depositID: 'overflow', token: 'pirate-ore:overflow',
      items: [{ typeID: 1230, quantity: 1 }, { typeID: 999, quantity: 1 }] }), /OVERFLOW/);
  });
  assert.equal(pool.listMiningDropoffs().find(row => row.typeID === 1230).available, 400);
  assert.equal(pool.getOperation(pirate.corporationID, 'pirate-ore:overflow'), null);
});

test("cancelled mining haul restores non-base holding custody without granting refinery stock", () => {
  const pirate = require('../src/space/npc/ambientTraffic/factionProductionOwners').getEmployer(1000157);
  const h = harness({ isMiningOre: () => true, authorize: (_employer, station) => station === 10 });
  const hold = { corporationID: pirate.corporationID, stationID: 99, arrivalStationID: 99,
    depositID: 'return', token: 'pirate-ore:return', items: [{ typeID: 1230, quantity: 400 }] };
  h.pool.holdMiningOre(hold);
  const haul = { corporationID: pirate.corporationID, dropoffCorporationID: pirate.corporationID,
    stationID: 99, destinationStationID: 10, token: 'cancel-haul', items: hold.items };
  h.pool.haulMiningOre(haul); assert.deepEqual(h.pool.listMiningDropoffs(), []);
  h.pool.cancelTransfer(haul);
  const pool = h.restart(); pool.cancelTransfer(haul);
  assert.equal(pool.listMiningDropoffs()[0].available, 400);
  assert.equal(pool.available(pirate.factionID, 1230, 99), 0);
  assert.equal(pool.available(pirate.factionID, 1230, 10), 0);
});

test("a market intake that throws is set aside instead of taking a slot every pulse", async () => {
  const h = harness();
  const { processIntake, INTAKE_FAULT_BACKOFF_MS } = require("../src/space/npc/ambientTraffic/livingFactionMarketIntake");
  const bad = h.pool.prepareIntake({ corporationID: industry.corporationID, stationID: 30, items: [{ typeID: 2, quantity: 1 }] });
  const good = h.pool.prepareIntake({ corporationID: industry.corporationID, stationID: 20, items: [{ typeID: 1, quantity: 3 }] });
  const attempts = [], failures = [];
  const dependencies = { state: {}, ledger: { factionResources: h.pool, factionAccess: { stations: () => [] } },
    catalog: { getStation: id => id === 30 ? null : { stationID: id }, getGood: () => ({ typeID: 1 }) },
    stockMap: new Map(), getStockRow: () => ({ quantity: 10 }), nowMs: 100, limit: 1,
    reportFailure: (...row) => failures.push(row),
    adjustStock: async details => { attempts.push(details.station.stationID); return { success: true }; } };
  assert.ok(bad.token && good.token);
  await processIntake(dependencies);
  assert.equal(failures.length, 1, "the bad intent fails once");
  assert.deepEqual(attempts, [], "and used the pulse's only slot");
  dependencies.nowMs = 200;
  await processIntake(dependencies);
  assert.deepEqual(attempts, [20], "while it is set aside, the healthy intent gets the slot");
  assert.equal(failures.length, 1);
  dependencies.nowMs = 100 + INTAKE_FAULT_BACKOFF_MS;
  await processIntake(dependencies);
  assert.equal(failures.length, 2, "after the back-off it is tried again");
});
