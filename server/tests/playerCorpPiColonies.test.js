"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createPiEveJs } = require("../src/_secondary/playerCorporations/pi/piEveJs");
const { createPiRates } = require("../src/_secondary/playerCorporations/pi/piRates");
const { createPiColonies, accrued, stockOf, nextPickupOf, CC_FALLBACK_PRICE, PICKUP_EVERY_MS, REFILL_MIN_MS, setupKey } = require("../src/_secondary/playerCorporations/pi/colonies");
const fakes = require("./helpers/playerCorp/piFakes");

const CORP = 98000001;
const MEMBER = 90000001;
const OTHER_MEMBER = 90000002;
const BARREN = 40900001;
const REGION = 10900001;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 12, 12, 0, 0);
const TABLE = "dynamicCorpPi";
// Construction of a CC 5 barren P0 colony: upgrade, launchpad, two ECUs.
const CONSTRUCTION = 6310000 + 900000 + 2 * 45000;

function world({ balance = 1e9, ccSellPrice = async () => 75000, staticOverrides = {} } = {}) {
  const clock = { now: T0 };
  const wallet = fakes.fakeWallet({ balance });
  const runtime = fakes.fakePlanetRuntimeStore();
  const eveJs = createPiEveJs({
    planetRuntimeStore: runtime.store,
    planetStaticData: { ...fakes.fakePlanetStaticData(), ...staticOverrides },
    referenceData: fakes.fakeReferenceData(),
    walletState: wallet.walletState,
  });
  const repo = fakes.memoryRepo();
  const priceAsks = [];
  const colonies = createPiColonies({
    repo,
    table: TABLE,
    eveJs,
    rates: createPiRates({ eveJs }),
    ccSellPrice: ccSellPrice ? async (typeID, regionID) => { priceAsks.push([typeID, regionID]); return ccSellPrice(typeID, regionID); } : undefined,
    regionOf: (systemID) => (systemID === 30900001 ? REGION : 0),
    now: () => clock.now,
  });
  return { clock, wallet, repo, colonies, priceAsks };
}

test("accrued: perHour times hours since the last pickup; without a storage the 14-day eve.js program caps it", () => {
  const record = { setupPaid: true, perHour: 100, lastPickupAt: T0 };
  assert.equal(accrued(record, T0), 0);
  assert.equal(accrued(record, T0 + 90 * 60 * 1000), 150);
  assert.equal(accrued(record, T0 + 7 * DAY), 16800);
  assert.equal(accrued(record, T0 + 10 * DAY), 24000, "no 7-day cap");
  assert.equal(accrued(record, T0 + 30 * DAY), 33600, "storage unknown: 336 hours at most");
  assert.equal(accrued({ ...record, perHour: 45.333 }, T0 + HOUR), 45, "whole units");
  assert.equal(accrued({ ...record, setupPaid: false }, T0 + DAY), 0, "nothing before the setup fee");
  assert.equal(accrued({ setupPaid: true, perHour: 10, setupPaidAt: T0 }, T0 + 2 * HOUR), 20, "since setup before the first pickup");
  assert.equal(accrued(record, T0 - HOUR), 0);
  assert.equal(accrued(null, T0), 0);
  assert.equal(accrued(record, NaN), 0, "a bad clock is not NaN goods");
  assert.equal(accrued(record, undefined), 0);
});

test("stockOf: production fills storage by volume, then stops; carry takes room first", () => {
  const volumeOf = (typeID) => ({ 1: 0.5, 2: 2 })[typeID] || 0;
  const storage = { capacityM3: 1000, volumeOf };
  const record = { setupPaid: true, perHour: 10, product: 1, lastPickupAt: T0 };
  // 1000 m3 / 0.5 = 2000 units = 200 hours, beyond the old 7 days (168 h).
  assert.equal(stockOf(record, T0 + 168 * HOUR, storage).made, 1680);
  assert.equal(stockOf(record, T0 + 168 * HOUR, storage).full, false);
  const full = stockOf(record, T0 + 30 * DAY, storage);
  assert.equal(full.made, 2000, "stops at storage, not lost, not wrapped");
  assert.equal(full.full, true);
  assert.equal(full.hours, 200, "worked 200 hours");
  assert.equal(full.fullAt, T0 + 200 * HOUR);
  assert.equal(full.usedM3, 1000);
  assert.equal(stockOf(record, T0 + 90 * DAY, storage).made, 2000, "a longer absence makes nothing more");
  // Stored goods (an old product, a remainder) take their volume first.
  const carried = { ...record, carry: [{ typeID: 2, quantity: 100 }, { typeID: 1, quantity: 400 }] };
  const stock = stockOf(carried, T0 + 30 * DAY, storage);
  assert.equal(stock.made, 1200, "(1000 - 200 - 200) / 0.5");
  assert.deepEqual(stock.carry, [{ typeID: 1, quantity: 400 }, { typeID: 2, quantity: 100 }]);
  // Storage already over (a downgrade): nothing more is made, the carry stays.
  const over = stockOf({ ...record, carry: [{ typeID: 2, quantity: 600 }] }, T0 + DAY, storage);
  assert.equal(over.made, 0);
  assert.equal(over.full, true);
  assert.equal(over.fullAt, T0);
});

test("nextPickupOf: two days after the last pickup, sooner when storage fills, never within a day", () => {
  const volumeOf = () => 1;
  const record = { setupPaid: true, perHour: 10, product: 1, lastPickupAt: T0 };
  assert.equal(PICKUP_EVERY_MS, 2 * DAY, "owner 8 Dec: a pickup every two days, not a week");
  assert.equal(nextPickupOf(record, { capacityM3: 1e9, volumeOf }), T0 + 2 * DAY, "two days when storage is not the limit");
  assert.equal(nextPickupOf(record, { capacityM3: 300, volumeOf }), T0 + 30 * HOUR, "when it fills before that (30 h)");
  assert.equal(nextPickupOf(record, { capacityM3: 50, volumeOf }), T0 + REFILL_MIN_MS, "a day at the soonest");
  assert.equal(nextPickupOf({ ...record, carry: [{ typeID: 1, quantity: 99 }] }, { capacityM3: 50, volumeOf }), T0 + DAY, "left full by a small hold: a day later");
  assert.equal(nextPickupOf({ ...record, setupPaid: false }, { capacityM3: 50, volumeOf }), null);
});

test("a failed record write never leaves a charge without its fee on record", async () => {
  const { colonies, wallet, repo } = world();
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  const write = repo.write;
  repo.write = () => ({ success: false, errorMsg: "disk" });
  const refused = await colonies.paySetup(CORP, MEMBER, BARREN);
  assert.equal(refused.errorMsg, "PI_COLONY_NOT_SAVED");
  assert.equal(wallet.calls.length, 0, "not charged before the fee is on record");
  assert.equal(colonies.install({ corporationID: CORP, characterID: OTHER_MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 }).errorMsg, "PI_COLONY_NOT_SAVED");
  repo.write = write;
  assert.equal((await colonies.paySetup(CORP, MEMBER, BARREN)).data.charged, true);
});

test("install saves the colony record with eve.js's sampled rate", () => {
  const { colonies, repo } = world();
  const result = colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  assert.equal(result.success, true);
  assert.equal(result.data.created, true);
  const stored = repo.read(TABLE, `/piColonies/${CORP}/${MEMBER}/${BARREN}`).data;
  assert.equal(stored.kind, "extraction");
  assert.equal(stored.product, fakes.P0.BASE_METALS);
  assert.equal(stored.ccLevel, 5);
  assert.equal(stored.perHour, 8000);
  assert.equal(stored.setupPaid, false);
  assert.equal(stored.lastPickupAt, null);
  assert.equal(stored.installedAt, T0);
  assert.equal(stored.solarSystemID, 30900001);
  assert.equal(stored.constructionCost, CONSTRUCTION);
  // Same again: the record as it is.
  assert.equal(colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 }).data.created, false);
  // A colony that cannot run says why and saves nothing.
  const bad = colonies.install({ corporationID: CORP, characterID: OTHER_MEMBER, planetID: BARREN, product: fakes.P0.IONIC, ccLevel: 5 });
  assert.deepEqual([bad.success, bad.errorMsg], [false, "PI_NOT_ON_PLANET"]);
  assert.equal(colonies.get(CORP, OTHER_MEMBER, BARREN), null);
  assert.equal(colonies.install({ corporationID: CORP, characterID: MEMBER }).errorMsg, "PI_COLONY_REQUIRED");
});

test("the setup fee is charged once: market CC price plus construction, journal 98", async () => {
  const { colonies, wallet, clock, priceAsks } = world();
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  clock.now = T0 + HOUR;
  const paid = await colonies.paySetup(CORP, MEMBER, BARREN);
  assert.equal(paid.success, true);
  assert.equal(paid.data.charged, true);
  assert.deepEqual(priceAsks, [[2524, REGION]]);
  assert.equal(wallet.calls.length, 1);
  const call = wallet.calls[0];
  assert.equal(call.characterID, MEMBER);
  assert.equal(call.amount, -(75000 + CONSTRUCTION));
  assert.equal(call.options.entryTypeID, 98);
  assert.equal(call.options.description, "Planetary construction on Test I");
  assert.equal(call.options.idempotencyKey, `pi-setup:${CORP}:${MEMBER}:${BARREN}:${T0}`);
  const record = colonies.get(CORP, MEMBER, BARREN);
  assert.deepEqual(record.setupFee, { commandCenter: 75000, commandCenterSource: "market", construction: CONSTRUCTION, total: 75000 + CONSTRUCTION });
  assert.equal(record.setupPaid, true);
  assert.equal(record.setupPaidAt, T0 + HOUR);
  assert.equal(record.lastPickupAt, T0 + HOUR, "production starts at setup");

  // Again, and twice at once: no second charge.
  const again = await Promise.all([colonies.paySetup(CORP, MEMBER, BARREN), colonies.paySetup(CORP, MEMBER, BARREN)]);
  assert.ok(again.every((r) => r.success && r.data.charged === false));
  assert.equal(wallet.calls.length, 1);
  assert.equal(wallet.charges().length, 1);
});

test("two calls in flight before the first lands charge once", async () => {
  const { colonies, wallet } = world();
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  const results = await Promise.all([colonies.paySetup(CORP, MEMBER, BARREN), colonies.paySetup(CORP, MEMBER, BARREN)]);
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.equal(wallet.charges().length, 1);
});

test("not enough ISK: PI_SETUP_NO_FUNDS, retried the next day with the same fee", async () => {
  const { colonies, wallet, clock } = world({ balance: 1000 });
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  const first = await colonies.paySetup(CORP, MEMBER, BARREN);
  assert.deepEqual([first.success, first.errorMsg, first.data.retryAt], [false, "PI_SETUP_NO_FUNDS", T0 + DAY]);
  assert.equal(colonies.get(CORP, MEMBER, BARREN).setupPaid, false);
  // Before the day is up: no call at all.
  clock.now = T0 + 23 * HOUR;
  assert.equal((await colonies.paySetup(CORP, MEMBER, BARREN)).errorMsg, "PI_SETUP_NO_FUNDS");
  assert.equal(wallet.calls.length, 1);
  assert.equal(colonies.accrued(colonies.get(CORP, MEMBER, BARREN)), 0);
  // The member earned in between.
  wallet.state.balance = 1e9;
  clock.now = T0 + DAY;
  const second = await colonies.paySetup(CORP, MEMBER, BARREN);
  assert.equal(second.success, true);
  assert.equal(wallet.calls.length, 2);
  assert.equal(wallet.calls[1].amount, wallet.calls[0].amount);
  assert.equal(wallet.calls[1].options.idempotencyKey, wallet.calls[0].options.idempotencyKey);
  assert.equal(colonies.get(CORP, MEMBER, BARREN).setupRetryAt, null);
});

test("a thrown charge is retried with the same key and amount, and lands once", async () => {
  const prices = [75000, 120000];
  const { colonies, wallet } = world({ ccSellPrice: async () => prices.shift() });
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  wallet.state.throwNext = true;
  const first = await colonies.paySetup(CORP, MEMBER, BARREN);
  assert.equal(first.success, false);
  const second = await colonies.paySetup(CORP, MEMBER, BARREN);
  assert.equal(second.success, true);
  assert.equal(wallet.calls[1].amount, -(75000 + CONSTRUCTION), "the fee fixed before the first charge");
  assert.equal(wallet.charges().length, 1);
});

test("the CC price falls back to its base price, then to 90,000", async () => {
  const noMarket = world({ ccSellPrice: async () => null });
  noMarket.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  await noMarket.colonies.paySetup(CORP, MEMBER, BARREN);
  assert.deepEqual(
    [noMarket.colonies.get(CORP, MEMBER, BARREN).setupFee.commandCenter, noMarket.colonies.get(CORP, MEMBER, BARREN).setupFee.commandCenterSource],
    [90000, "base"],
  );

  const failing = world({ ccSellPrice: async () => { throw new Error("daemon down"); } });
  failing.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  assert.equal((await failing.colonies.paySetup(CORP, MEMBER, BARREN)).success, true);
  assert.equal(failing.colonies.get(CORP, MEMBER, BARREN).setupFee.commandCenterSource, "base");

  // No order and no base price: 90,000.
  const realStatic = fakes.fakePlanetStaticData();
  const bare = world({ ccSellPrice: async () => null, staticOverrides: { getTypeBasePrice: (typeID) => (typeID === 2524 ? 0 : realStatic.getTypeBasePrice(typeID)) } });
  bare.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  await bare.colonies.paySetup(CORP, MEMBER, BARREN);
  const fee = bare.colonies.get(CORP, MEMBER, BARREN).setupFee;
  assert.deepEqual([fee.commandCenter, fee.commandCenterSource, fee.total], [CC_FALLBACK_PRICE, "fallback", 90000 + CONSTRUCTION]);
});

test("a re-install on the same planet keeps the paid setup; a new install after removal pays again", async () => {
  const { colonies, wallet, clock } = world();
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  await colonies.paySetup(CORP, MEMBER, BARREN);
  clock.now = T0 + 3 * DAY;
  // Carbon runs on the same launchpad and two ECUs: free, at once.
  const changed = colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.CARBON, ccLevel: 5 });
  assert.equal(changed.data.record.setupPaid, true);
  assert.equal(changed.data.record.product, fakes.P0.CARBON);
  assert.equal(changed.data.record.lastPickupAt, T0 + 3 * DAY);
  assert.deepEqual(changed.data.record.carry, [{ typeID: fakes.P0.BASE_METALS, quantity: 8000 * 72 }], "what the old setup made is kept");
  assert.equal(changed.data.record.pendingChange, null);
  assert.deepEqual(changed.data.record.lastChange.fee, { commandCenter: 0, pins: 0, total: 0 });
  assert.equal((await colonies.paySetup(CORP, MEMBER, BARREN)).data.charged, false);
  assert.equal((await colonies.payChange(CORP, MEMBER, BARREN)).data.charged, false);
  assert.equal(wallet.charges().length, 1);

  assert.equal(colonies.remove(CORP, MEMBER, BARREN), true);
  assert.equal(colonies.get(CORP, MEMBER, BARREN), null);
  clock.now = T0 + 10 * DAY;
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  assert.equal((await colonies.paySetup(CORP, MEMBER, BARREN)).data.charged, true);
  assert.equal(wallet.charges().length, 2);
});

// Pins in the fakes: launchpad 900,000, ECU 45,000, basic factory 75,000.
async function paidColony(product, ccLevel, opts) {
  const w = world(opts);
  w.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product, ccLevel });
  await w.colonies.paySetup(CORP, MEMBER, BARREN);
  return w;
}

test("a CC upgrade of a paid colony pays the eve.js upgrade cost and the pins it adds, journal 98, once per colony and level", async () => {
  const { colonies, wallet, clock } = await paidColony(fakes.P0.BASE_METALS, 1);
  clock.now = T0 + 2 * DAY;
  const asked = colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 3 });
  const record = asked.data.record;
  assert.equal(record.ccLevel, 1, "the old setup runs until the fee is paid");
  assert.equal(record.perHour, 3200);
  const pending = record.pendingChange;
  // CC 1 -> 3 (2,710,000 - 580,000) and a second ECU.
  assert.deepEqual(pending.fee, { commandCenter: 2130000, pins: 45000, total: 2175000 });
  assert.equal(pending.key, `pi-change:${CORP}:${MEMBER}:${BARREN}:${T0}:1:L3:${fakes.P0.BASE_METALS}`);
  // Asked again: the same pending change, the same key.
  assert.equal(colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 3 }).data.record.pendingChange.key, pending.key);

  clock.now = T0 + 2 * DAY + HOUR;
  const both = await Promise.all([colonies.payChange(CORP, MEMBER, BARREN), colonies.payChange(CORP, MEMBER, BARREN)]);
  assert.equal(both.filter((r) => r.success && r.data.charged).length, 1);
  assert.equal(wallet.charges().length, 2, "the setup and the upgrade");
  const call = wallet.calls[wallet.calls.length - 1];
  assert.deepEqual([call.amount, call.options.entryTypeID, call.options.idempotencyKey], [-2175000, 98, pending.key]);
  assert.equal(call.options.description, "Planetary construction on Test I");
  const upgraded = colonies.get(CORP, MEMBER, BARREN);
  assert.deepEqual([upgraded.ccLevel, upgraded.perHour, upgraded.changes, upgraded.pendingChange], [3, 5200, 1, null]);
  assert.equal(upgraded.lastPickupAt, T0 + 2 * DAY + HOUR);
  assert.deepEqual(upgraded.carry, [{ typeID: fakes.P0.BASE_METALS, quantity: 3200 * 49 }], "the old setup's output up to the payment is carried");
  assert.equal((await colonies.payChange(CORP, MEMBER, BARREN)).data.charged, false);

  // The next upgrade is a new key (seq 2).
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  const next = colonies.get(CORP, MEMBER, BARREN).pendingChange;
  assert.equal(next.key, `pi-change:${CORP}:${MEMBER}:${BARREN}:${T0}:2:L5:${fakes.P0.BASE_METALS}`);
  assert.deepEqual(next.fee, { commandCenter: 6310000 - 2710000, pins: 0, total: 3600000 });
});

test("a product change pays only for the pins it adds; a downgrade or a smaller layout is free", async () => {
  const { colonies, wallet, clock } = await paidColony(fakes.P0.BASE_METALS, 5);
  // Reactive Metals at CC 5: two basic factories on top of the same launchpad and ECUs.
  const asked = colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P1.REACTIVE_METALS, ccLevel: 5 });
  assert.deepEqual(asked.data.record.pendingChange.fee, { commandCenter: 0, pins: 150000, total: 150000 });
  assert.equal((await colonies.payChange(CORP, MEMBER, BARREN)).data.charged, true);
  assert.equal(wallet.calls[wallet.calls.length - 1].amount, -150000);
  assert.equal(colonies.get(CORP, MEMBER, BARREN).product, fakes.P1.REACTIVE_METALS);

  // Down to CC 4 (one factory): nothing to build.
  clock.now = T0 + DAY;
  const down = colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P1.REACTIVE_METALS, ccLevel: 4 });
  assert.deepEqual([down.data.record.ccLevel, down.data.record.pendingChange], [4, null]);
  // Back to Base Metals: fewer pins, free.
  const back = colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 4 });
  assert.deepEqual([back.data.record.product, back.data.record.pendingChange], [fakes.P0.BASE_METALS, null]);
  assert.equal(wallet.charges().length, 2);
});

test("a pending change is dropped when the colony goes back to its setup, and replaced by another change", async () => {
  const { colonies, wallet } = await paidColony(fakes.P0.BASE_METALS, 3);
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  assert.ok(colonies.get(CORP, MEMBER, BARREN).pendingChange);
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 3 });
  assert.equal(colonies.get(CORP, MEMBER, BARREN).pendingChange, null);
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 4 });
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  assert.equal(colonies.get(CORP, MEMBER, BARREN).pendingChange.ccLevel, 5);
  await colonies.payChange(CORP, MEMBER, BARREN);
  assert.equal(wallet.calls[wallet.calls.length - 1].amount, -(6310000 - 2710000));
  assert.equal(colonies.get(CORP, MEMBER, BARREN).ccLevel, 5);
});

test("a change the member cannot pay waits a day; a thrown charge is retried with the same key and lands once", async () => {
  const { colonies, wallet, clock } = await paidColony(fakes.P0.BASE_METALS, 3);
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  wallet.state.balance = 1000;
  const refused = await colonies.payChange(CORP, MEMBER, BARREN);
  assert.deepEqual([refused.success, refused.errorMsg, refused.data.retryAt], [false, "PI_CHANGE_NO_FUNDS", T0 + DAY]);
  assert.equal(colonies.get(CORP, MEMBER, BARREN).ccLevel, 3);
  clock.now = T0 + 23 * HOUR;
  const calls = wallet.calls.length;
  assert.equal((await colonies.payChange(CORP, MEMBER, BARREN)).errorMsg, "PI_CHANGE_NO_FUNDS");
  assert.equal(wallet.calls.length, calls, "no call before the day is up");
  wallet.state.balance = 1e9;
  clock.now = T0 + DAY;
  wallet.state.throwNext = true;
  assert.equal((await colonies.payChange(CORP, MEMBER, BARREN)).success, false);
  assert.equal(colonies.get(CORP, MEMBER, BARREN).ccLevel, 3);
  assert.equal((await colonies.payChange(CORP, MEMBER, BARREN)).data.charged, true);
  const keys = wallet.calls.slice(-3).map((call) => call.options.idempotencyKey);
  assert.equal(new Set(keys).size, 1, "every try asks with the same key");
  assert.equal(wallet.charges().length, 2);
  assert.equal(colonies.get(CORP, MEMBER, BARREN).ccLevel, 5);
});

test("an unpaid colony refused for want of ISK asks the new setup's fee after a change; an unknown outcome keeps the fixed fee", async () => {
  const poor = world({ balance: 1000 });
  poor.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 1 });
  await poor.colonies.paySetup(CORP, MEMBER, BARREN);
  assert.ok(poor.colonies.get(CORP, MEMBER, BARREN).setupFee);
  poor.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  assert.equal(poor.colonies.get(CORP, MEMBER, BARREN).setupFee, null);
  poor.wallet.state.balance = 1e9;
  await poor.colonies.paySetup(CORP, MEMBER, BARREN);
  assert.equal(poor.colonies.get(CORP, MEMBER, BARREN).setupFee.construction, CONSTRUCTION);
  const keys = poor.wallet.calls.map((call) => call.options.idempotencyKey);
  assert.deepEqual(keys, [`pi-setup:${CORP}:${MEMBER}:${BARREN}:${T0}`, `pi-setup:${CORP}:${MEMBER}:${BARREN}:${T0}:s1`], "the new amount asks under its own key");

  const flaky = world();
  flaky.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 1 });
  flaky.wallet.state.throwNext = true;
  await flaky.colonies.paySetup(CORP, MEMBER, BARREN);
  const fixed = flaky.colonies.get(CORP, MEMBER, BARREN).setupFee;
  flaky.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  assert.deepEqual(flaky.colonies.get(CORP, MEMBER, BARREN).setupFee, fixed, "the same key must ask the same amount");
});

// ---- a refusal on record that a later try has passed ----

const saveColony = (w, record) => w.repo.write(TABLE, `/piColonies/${CORP}/${MEMBER}/${BARREN}`, record);
const colonyOf = (w) => w.colonies.get(CORP, MEMBER, BARREN);
const installAt = (w, ccLevel) => w.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel });

for (const refusals of [1, 2]) {
  test(`a setup paid after ${refusals} refusal(s) whose paid write was lost, then a CC level change: the fee is kept and charged once`, async () => {
    const w = world({ balance: 1000 });
    installAt(w, 4);
    for (let i = 0; i < refusals; i += 1) {
      assert.equal((await w.colonies.paySetup(CORP, MEMBER, BARREN)).errorMsg, "PI_SETUP_NO_FUNDS");
      w.clock.now += DAY;
    }
    w.wallet.state.balance = 1e9;
    const key = setupKey(colonyOf(w));
    // What the record says while the charge is out: the try cleared the refusal first.
    let during = null;
    const charge = w.wallet.walletState.adjustCharacterBalanceAsync;
    w.wallet.walletState.adjustCharacterBalanceAsync = async (...args) => {
      during = colonyOf(w);
      return charge(...args);
    };
    assert.equal((await w.colonies.paySetup(CORP, MEMBER, BARREN)).success, true);
    assert.equal(during.setupError, null, "a new try clears the refusal");
    // A crash lost the paid write; the record is as it was during the charge.
    saveColony(w, during);
    installAt(w, 5);
    assert.deepEqual([colonyOf(w).setupFee, setupKey(colonyOf(w))], [during.setupFee, key], "the fee and its key are kept");
    assert.equal((await w.colonies.paySetup(CORP, MEMBER, BARREN)).success, true);
    assert.equal(w.wallet.charges().length, 1, "one setup charged");
    assert.equal(w.wallet.state.balance, 1e9 - during.setupFee.total);
  });
}

test("a setup truly refused asks the new setup's own fee under :s<n>; a record saved with a setupSeq keeps its key", async () => {
  const w = world({ balance: 1000 });
  installAt(w, 4);
  await w.colonies.paySetup(CORP, MEMBER, BARREN);
  const key = setupKey(colonyOf(w));
  installAt(w, 5);
  assert.equal(colonyOf(w).setupFee, null);
  assert.equal(setupKey(colonyOf(w)), `${key}:s1`);
  w.wallet.state.balance = 1e9;
  assert.equal((await w.colonies.paySetup(CORP, MEMBER, BARREN)).success, true);
  assert.deepEqual(w.wallet.charges().map(([charged]) => charged), [`${key}:s1`]);

  const old = world();
  installAt(old, 4);
  const saved = { ...colonyOf(old), setupSeq: 2 };
  delete saved.setupAsk;
  saveColony(old, saved);
  assert.match(setupKey(colonyOf(old)), /:\d+:2$/);
  installAt(old, 5);
  assert.equal(setupKey(colonyOf(old)), setupKey(saved), "a saved key never changes");
  saveColony(old, { ...colonyOf(old), setupFee: { total: 5 }, setupError: "PI_SETUP_NO_FUNDS" });
  installAt(old, 4);
  assert.equal(setupKey(colonyOf(old)), `${setupKey(saved)}:s1`);
});

test("a setup fee whose charge is out is kept by a change made meanwhile", async () => {
  const w = world({ balance: 1000 });
  installAt(w, 4);
  await w.colonies.paySetup(CORP, MEMBER, BARREN);
  w.clock.now += DAY;
  w.wallet.state.balance = 1e9;
  const charge = w.wallet.walletState.adjustCharacterBalanceAsync;
  let kept = null;
  w.wallet.walletState.adjustCharacterBalanceAsync = async (...args) => {
    // The refusal is on record again (an older write landed late): the charge in flight still keeps the fee.
    saveColony(w, { ...colonyOf(w), setupError: "PI_SETUP_NO_FUNDS" });
    assert.ok(w.colonies.feeToKeep(colonyOf(w)), "a fee in flight may be charged");
    installAt(w, 5);
    kept = colonyOf(w).setupFee;
    return charge(...args);
  };
  await w.colonies.paySetup(CORP, MEMBER, BARREN);
  assert.ok(kept && kept.total > 0, "the change kept the fee");
});

test("a colony removed while its charge is out is not written back", async () => {
  // The wallet call removes the colony (the picker dropped it meanwhile) before it answers.
  const removeDuringCharge = (w) => {
    const charge = w.wallet.walletState.adjustCharacterBalanceAsync;
    w.wallet.walletState.adjustCharacterBalanceAsync = async (...args) => {
      w.colonies.remove(CORP, MEMBER, BARREN);
      return charge(...args);
    };
  };
  for (const balance of [1e9, 1000]) {
    const w = await paidColony(fakes.P0.BASE_METALS, 3);
    w.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
    w.wallet.state.balance = balance;
    removeDuringCharge(w);
    await w.colonies.payChange(CORP, MEMBER, BARREN);
    assert.equal(w.colonies.get(CORP, MEMBER, BARREN), null, `change, balance ${balance}`);
  }
  for (const balance of [1e9, 1000]) {
    const w = world({ balance });
    w.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
    removeDuringCharge(w);
    await w.colonies.paySetup(CORP, MEMBER, BARREN);
    assert.equal(w.colonies.get(CORP, MEMBER, BARREN), null, `setup, balance ${balance}`);
  }
  // Removed before the fee is fixed (while the CC price is asked): nothing is written.
  const w = world();
  w.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  const paying = w.colonies.paySetup(CORP, MEMBER, BARREN);
  w.colonies.remove(CORP, MEMBER, BARREN);
  assert.equal((await paying).errorMsg, "PI_NO_COLONY");
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN), null);
  assert.equal(w.wallet.calls.length, 0);
});

test("a change asked while another is being charged is priced again from the setup just built", async () => {
  const { colonies, wallet } = await paidColony(fakes.P0.BASE_METALS, 3);
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 4 });
  const paying = colonies.payChange(CORP, MEMBER, BARREN);
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  await paying;
  const record = colonies.get(CORP, MEMBER, BARREN);
  assert.equal(record.ccLevel, 4, "what was charged is built");
  assert.equal(record.pendingChange.ccLevel, 5, "the later change still waits");
  assert.deepEqual(record.pendingChange.fee, { commandCenter: 6310000 - 4210000, pins: 0, total: 2100000 });
  assert.equal(record.pendingChange.seq, 2);
  assert.equal(wallet.charges().length, 2);
});

test("a change that replaces one refused for want of ISK keeps its day's wait", async () => {
  const { colonies, wallet } = await paidColony(fakes.P0.BASE_METALS, 3);
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  wallet.state.balance = 1000;
  await colonies.payChange(CORP, MEMBER, BARREN);
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 4 });
  assert.equal(colonies.get(CORP, MEMBER, BARREN).pendingChange.retryAt, T0 + DAY);
  const calls = wallet.calls.length;
  assert.equal((await colonies.payChange(CORP, MEMBER, BARREN)).errorMsg, "PI_CHANGE_NO_FUNDS");
  assert.equal(wallet.calls.length, calls);
});

test("notePickup keeps the last finished pickup on the colony", async () => {
  const { colonies } = await paidColony(fakes.P0.BASE_METALS, 5);
  colonies.notePickup(CORP, MEMBER, BARREN, { at: T0 + DAY, carried: 1500.4, tax: 12345, real: true });
  assert.deepEqual(colonies.get(CORP, MEMBER, BARREN).lastPickup, { at: T0 + DAY, carried: 1500, tax: 12345, real: true });
  assert.equal(colonies.notePickup(CORP, OTHER_MEMBER, BARREN, { at: T0 }), null);
});

test("recordPickup moves the accrual start; list finds a member's and the corp's colonies", async () => {
  const { colonies, clock } = world();
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  colonies.install({ corporationID: CORP, characterID: OTHER_MEMBER, planetID: 40900002, product: fakes.P0.CARBON, ccLevel: 3 });
  assert.equal(colonies.recordPickup(CORP, MEMBER, BARREN), null, "not before setup");
  await colonies.paySetup(CORP, MEMBER, BARREN);
  clock.now = T0 + 2 * HOUR;
  assert.equal(colonies.accrued(colonies.get(CORP, MEMBER, BARREN)), 16000);
  colonies.recordPickup(CORP, MEMBER, BARREN);
  assert.equal(colonies.accrued(colonies.get(CORP, MEMBER, BARREN)), 0);
  assert.deepEqual(colonies.list(CORP).map((r) => [r.characterID, r.planetID]), [[MEMBER, BARREN], [OTHER_MEMBER, 40900002]]);
  assert.deepEqual(colonies.list(CORP, OTHER_MEMBER).map((r) => r.planetID), [40900002]);
  assert.deepEqual(colonies.list(0), []);
});

test("a colony's storage is its Command Center and launchpad (eve.js capacity), its goods' eve.js volume", async () => {
  const { colonies, clock } = world();
  const made = colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  assert.equal(made.data.record.storageM3, 500 + 10000);
  await colonies.paySetup(CORP, MEMBER, BARREN);
  const record = colonies.get(CORP, MEMBER, BARREN);
  // 8,000 base metals an hour at 0.005 m3: 10,500 m3 hold 2,100,000 units, 262.5 hours.
  assert.equal(record.perHour, 8000);
  assert.equal(colonies.accrued(record, T0 + 7 * DAY), 8000 * 168);
  assert.equal(colonies.accrued(record, T0 + 10 * DAY), 8000 * 240, "beyond 7 days");
  assert.equal(colonies.accrued(record, T0 + 30 * DAY), 2100000, "then it stops at storage");
  assert.equal(colonies.stock(record, T0 + 30 * DAY).full, true);
  assert.equal(colonies.stock(record, T0 + 10 * DAY).full, false);
  assert.equal(colonies.nextPickupAt(record), T0 + 2 * DAY, "two days, storage nowhere near full");
  // An older record without storageM3 reads it from its rate.
  const { storageM3, ...older } = record;
  assert.equal(storageM3, 10500);
  assert.equal(colonies.accrued(older, T0 + 30 * DAY), 2100000);
  clock.now = T0 + 30 * DAY;
  assert.equal(colonies.accrued(colonies.get(CORP, MEMBER, BARREN)), 2100000);
});

test("recordPickup keeps what the hold left as carry, once per trip; a change after the goods were fixed only loses what was taken", async () => {
  const { colonies, clock } = world();
  colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 5 });
  await colonies.paySetup(CORP, MEMBER, BARREN);
  const at = T0 + 2 * HOUR;
  clock.now = at;
  assert.equal(colonies.accrued(colonies.get(CORP, MEMBER, BARREN)), 16000);
  const taken = [{ typeID: fakes.P0.BASE_METALS, quantity: 6000 }];
  const left = [{ typeID: fakes.P0.BASE_METALS, quantity: 10000 }];
  colonies.recordPickup(CORP, MEMBER, BARREN, at, { tripID: "trip-1", left, taken });
  let record = colonies.get(CORP, MEMBER, BARREN);
  assert.equal(record.lastPickupAt, at);
  assert.deepEqual(record.carry, left);
  assert.equal(record.pickedTrip, "trip-1");
  // Applied again (a restart): nothing changes.
  clock.now = at + HOUR;
  colonies.recordPickup(CORP, MEMBER, BARREN, at, { tripID: "trip-1", left: [], taken });
  assert.deepEqual(colonies.get(CORP, MEMBER, BARREN).carry, left);
  // The stock an hour later: the remainder plus an hour's output.
  const stock = colonies.stock(colonies.get(CORP, MEMBER, BARREN), at + HOUR);
  assert.equal(stock.made, 8000);
  assert.deepEqual(stock.carry, left);
  // A free change (a downgrade) after a second trip fixed its goods moves the stock into carry;
  // that trip's record then takes off only what it carried.
  const fixedAt = at + 2 * HOUR;
  clock.now = fixedAt + 10 * 60 * 1000;
  const changed = colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P0.BASE_METALS, ccLevel: 4 });
  assert.equal(changed.success, true);
  record = colonies.get(CORP, MEMBER, BARREN);
  assert.ok(record.lastPickupAt > fixedAt);
  const stored = record.carry[0].quantity;
  colonies.recordPickup(CORP, MEMBER, BARREN, fixedAt, { tripID: "trip-2", left: [], taken: [{ typeID: fakes.P0.BASE_METALS, quantity: 20000 }] });
  record = colonies.get(CORP, MEMBER, BARREN);
  assert.equal(record.carry[0].quantity, stored - 20000);
  assert.equal(record.lastPickupAt, clock.now, "the change's accrual start stays");
  colonies.recordPickup(CORP, MEMBER, BARREN, fixedAt, { tripID: "trip-2", left: [], taken: [{ typeID: fakes.P0.BASE_METALS, quantity: 20000 }] });
  assert.equal(colonies.get(CORP, MEMBER, BARREN).carry[0].quantity, stored - 20000, "never taken twice");
});
