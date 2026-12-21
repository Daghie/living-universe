"use strict";

require("./helpers/testEnv")();

// The two-day PI pickup (playerCorporations/pi/piPickups) against fake eve.js PI modules, a
// fake wallet, corp wallet and hangar.

const assert = require("node:assert/strict");
const test = require("node:test");

const { PICKUP_EVERY_MS } = require("../src/_secondary/playerCorporations/pi/colonies");
const fakes = require("./helpers/playerCorp/piFakes");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { world, CORP, OTHER_CORP, MEMBER, BARREN, HULL, HOUR, DAY, T0, TRIP, STEP } = require("./helpers/playerCorp/piPickupWorld");

const goodsOf = (w) => w.goods();
const colonyOf = (w) => w.colonies.get(CORP, MEMBER, BARREN);
// Time until the colony's next pickup is due (two days, sooner once storage is full).
const dueIn = (w) => w.colonies.nextPickupAt(colonyOf(w)) - w.clock.now;
// Hours a colony works from its last pickup until storage is full (with a 48 h pickup, a colony that fills slower is picked at 48 h).
const fillHours = (w) => w.colonies.stock(colonyOf(w), colonyOf(w).lastPickupAt + 365 * DAY).hours;

test("the first trip pays the setup fee and builds the colony; it brings nothing home", async () => {
  const w = world();
  assert.equal(w.install().success, true);
  await w.pickups.tick(CORP);
  const record = w.colonies.get(CORP, MEMBER, BARREN);
  assert.equal(record.setupPaid, true);
  assert.equal(w.wallet.calls.filter((call) => call.options.entryTypeID === 98).length, 1);
  assert.equal(w.state.activeHull, HULL, "the pilot boarded its PI ship");
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true);
  assert.equal(w.pickups.isFlying(CORP, MEMBER, HULL), true);
  assert.equal(w.pickups.isPlanetFlying(CORP, MEMBER, BARREN), true);
  assert.equal(w.pickups.isPlanetFlying(CORP, MEMBER, BARREN + 1), false);
  await w.run(TRIP * 2 + 5 * 60 * 1000);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.pickups.isPlanetFlying(CORP, MEMBER, BARREN), false);
  assert.equal(w.state.activeHull, null, "the pilot left the ship again");
  assert.equal(goodsOf(w).length, 0);
  assert.equal(w.taxCharges().length, 0);
  assert.equal(w.pickups.recent(CORP)[0].setup, true);
  // Not due again for two days from the setup.
  await w.run(PICKUP_EVERY_MS - HOUR);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false, "not due before the two days are up");
});

test("a two-day pickup: goods keyed into the base Industry division, export tax at the office rate, lastPickupAt moves on", async () => {
  const w = world();
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const setupAt = w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt;
  const perHour = w.colonies.get(CORP, MEMBER, BARREN).perHour;
  assert.ok(perHour > 0);
  // A fixed 48 h, not the constant: the row is red if the cadence ever goes back to a week.
  await w.run(2 * DAY - HOUR);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false, "not due before 48 h");
  await w.run(HOUR + 2 * STEP);
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const record = w.colonies.get(CORP, MEMBER, BARREN);
  assert.ok(record.lastPickupAt >= setupAt + 2 * DAY, "the next accrual starts at the pickup");
  const granted = goodsOf(w);
  assert.equal(granted.length, 1);
  assert.match(granted[0].key, new RegExp(`^pi:${CORP}:\\d+-\\d+:${fakes.P1.REACTIVE_METALS}$`));
  const units = granted[0].items[0].quantity;
  assert.ok(units > 0 && units <= Math.floor((perHour * (record.lastPickupAt - setupAt)) / HOUR + 1e-9), "what the hours since the setup made");
  assert.ok(units >= Math.floor(perHour * 48), "the two days since the setup, not a week");
  const request = w.calls.deposits.find((call) => call.key.startsWith("pi:"));
  assert.equal(request.officeID, 777, "the base office");
  assert.equal(request.division, 1);
  const taxes = w.taxCharges();
  assert.equal(taxes.length, 1);
  assert.equal(taxes[0].options.entryTypeID, 97);
  assert.equal(taxes[0].amount, -Math.round(units * 10 * 0.17));
  assert.equal(w.calls.credits.length, 0, "InterBus is an ISK sink");
  assert.equal(w.pickups.recent(CORP)[0].stage, "done");
});

// Owner/MA 15 Dec: one INFO line per finished pickup, so PI is provable from the log.
test("a normal pickup logs exactly one INFO line: corp, pilot, planet, carried, tax, next pickup; the setup trip logs none", async () => {
  const w = world();
  const lines = [];
  w.options.log.info = (message) => lines.push(String(message));
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  assert.deepEqual(lines.filter((line) => line.includes("[piPickups] corp=")), [], "the setup trip carries nothing home: no pickup line");
  await w.run(2 * DAY + 2 * STEP);
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const mine = lines.filter((line) => line.startsWith("[piPickups] corp="));
  assert.equal(mine.length, 1, mine.join("\n"));
  const units = goodsOf(w)[0].items[0].quantity;
  const tax = -w.taxCharges()[0].amount;
  assert.match(mine[0], new RegExp(`^\\[piPickups\\] corp=${CORP} pilot=${MEMBER} planet=.+ carried=${units} tax=${tax} ISK next=\\d{4}-\\d\\d-\\d\\dT`));
});

test("a restart at every stage grants and charges once", async () => {
  const w = world();
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  await w.run(PICKUP_EVERY_MS, { restarts: true });
  await w.run(TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  assert.equal(goodsOf(w).length, 1);
  assert.equal(w.taxCharges().length, 1);
  assert.equal(new Set(w.wallet.charges().map(([key]) => key)).size, w.wallet.charges().length);
  // Next pickup two days later, still one grant per trip.
  await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  assert.equal(goodsOf(w).length, 2);
  assert.equal(new Set(goodsOf(w).map((entry) => entry.key)).size, 2);
});

test("an unloading that cannot be confirmed is tried again with the same key", async () => {
  const w = world();
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(PICKUP_EVERY_MS);
  w.state.ambiguousDeposit = 3;
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const keys = new Set(w.calls.deposits.map((call) => call.key));
  assert.equal(keys.size, 1);
  assert.equal(goodsOf(w).length, 1);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
});

test("the PI hold caps the goods; the rest stays stored at the colony and goes home next time", async () => {
  const w = world({ holdM3: 5, volume: 1 });
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000);
  const [entry] = goodsOf(w);
  assert.equal(entry.items[0].quantity, 5);
  assert.equal(w.taxCharges()[0].amount, -Math.round(5 * 10 * 0.17), "tax only on what is carried");
  const record = colonyOf(w);
  const stored = w.colonies.carryOf(record);
  assert.equal(stored.length, 1);
  assert.ok(stored[0].quantity > 1000, "the two days' output less the 5 carried stays at the colony");
  // The next pickup takes the oldest stored goods first, five more.
  await w.run(dueIn(w) + TRIP * 2 + 10 * 60 * 1000);
  assert.equal(goodsOf(w).length, 2);
  const after = w.colonies.carryOf(colonyOf(w));
  assert.ok(after[0].quantity >= stored[0].quantity - 5, "nothing stored was lost");
});

test("a hold that takes nothing: no trip flies, the colony keeps its goods and stalls", async () => {
  const w = world({ holdM3: 0.1, volume: 1 });
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000); // the setup trip flies (it carries nothing)
  const before = colonyOf(w).lastPickupAt;
  await w.run(PICKUP_EVERY_MS + DAY);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(goodsOf(w).length, 0);
  assert.equal(colonyOf(w).lastPickupAt, before, "nothing was taken");
  assert.match(w.pickups.describe(CORP).info.join(" "), /hold is too small/);
  assert.equal(w.pickups.recent(CORP).length, 1, "only the setup trip");
});

test("a long absence: the colony makes goods beyond 7 days until its storage is full, then stops; the full store goes home", async () => {
  const w = world();
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const setupAt = colonyOf(w).lastPickupAt;
  // No PI ship for 70 days: reactive metals (45.333 an hour, 0.19 m3) fill 10,500 m3 in about 51 days.
  const ship = w.state.hull;
  w.state.hull = null;
  w.clock.now += 20 * DAY;
  const at20 = w.colonies.stock(colonyOf(w), w.clock.now);
  assert.equal(at20.full, false);
  assert.ok(at20.made > Math.floor(colonyOf(w).perHour * 168), "more than a week's output after 20 days");
  w.clock.now += 50 * DAY;
  const stock = w.colonies.stock(colonyOf(w), w.clock.now);
  const capacity = Math.floor(10500 / 0.19 + 1e-9);
  assert.equal(stock.full, true, "stalled");
  assert.equal(stock.made, capacity);
  assert.equal(w.colonies.stock(colonyOf(w), w.clock.now + 30 * DAY).made, capacity, "a stalled colony makes nothing more");
  assert.ok(w.colonies.nextPickupAt(colonyOf(w)) <= w.clock.now, "due");
  w.state.hull = ship;
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const [entry] = goodsOf(w);
  assert.equal(entry.items[0].quantity, capacity, "the whole store, nothing lost");
  assert.ok(colonyOf(w).lastPickupAt > setupAt + 70 * DAY);
  assert.deepEqual(w.colonies.carryOf(colonyOf(w)), []);
});

test("a hold smaller than the stock, with a restart at every tick: each unit goes home or stays stored, never twice", async () => {
  const w = world({ holdM3: 5, volume: 1 });
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  const setupAt = colonyOf(w).lastPickupAt;
  const perHour = colonyOf(w).perHour;
  await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  const firstAt = colonyOf(w).lastPickupAt;
  assert.equal(goodsOf(w).length, 1);
  await w.run(dueIn(w) + TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  const secondAt = colonyOf(w).lastPickupAt;
  assert.equal(goodsOf(w).length, 2);
  assert.ok(secondAt > firstAt);
  const granted = goodsOf(w).reduce((sum, entry) => sum + entry.items[0].quantity, 0);
  assert.equal(granted, 10, "five a trip");
  const stored = w.colonies.carryOf(colonyOf(w))[0].quantity;
  const made = Math.floor((perHour * (firstAt - setupAt)) / HOUR + 1e-9) + Math.floor((perHour * (secondAt - firstAt)) / HOUR + 1e-9);
  assert.equal(granted + stored, made, "granted plus stored is all that was made");
  assert.equal(w.taxCharges().length, 2, "one export tax a trip");
});

test("no PI ship at the base: no trip and a note", async () => {
  const w = world({ noShip: true });
  w.install();
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.wallet.calls.length, 0, "no setup fee without a trip");
  assert.match(w.pickups.describe(CORP).info[0], /no PI ship/);
});

test("a player in the system holds the trip back", async () => {
  const w = world();
  w.install();
  w.state.present = true;
  w.restart();
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN).setupPaid, false, "the setup waits too");
  w.state.present = false;
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true);
  // A player who arrives while the pilot flies out holds it at the edge.
  w.state.present = true;
  await w.run(TRIP * 3);
  assert.equal(w.pickups.describe(CORP).active[0].stage, "outbound");
  w.state.present = false;
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
});

test("a setup the pilot cannot pay sends nobody; it is retried a day later", async () => {
  const w = world({ balance: 1000 });
  w.install();
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN).setupPaid, false);
  w.wallet.state.balance = 1e9;
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false, "still inside the retry wait");
  w.clock.now += DAY + STEP;
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true);
});

test("our corp's own customs office: the tax is credited to the corp wallet once", async () => {
  const office = { itemID: 1000000000001, planetID: BARREN, groupID: 1025, ownerID: CORP, corporationID: CORP, rate: 0.05, taxRates: { corporation: 0.05 } };
  const w = world({ office });
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  const taxes = w.taxCharges();
  assert.equal(taxes.length, 1);
  assert.equal(taxes[0].amount < 0, true);
  const credits = w.calls.credits.filter((call) => call.options.idempotencyKey.startsWith("pi-credit:"));
  assert.ok(credits.length >= 1);
  assert.equal(new Set(credits.map((call) => call.options.idempotencyKey)).size, 1, "one credit key");
  assert.equal(credits[0].corporationID, CORP);
  assert.equal(credits[0].delta, -taxes[0].amount);
  assert.equal(credits[0].options.entryTypeID, 97);
});

test("a player office charges the pilot's rate as eve.js gives it, not the bare corp rate (phase 8 live check)", async () => {
  // eve.js answers a player office only for a character: the corp rate plus the
  // high-sec add-on for a member of the owner corp (15% here), null without one.
  const office = { itemID: 1000000000001, planetID: BARREN, groupID: 1025, ownerID: CORP, corporationID: CORP, rate: null, pilotRates: { [MEMBER]: 0.15 }, taxRates: { corporation: 0.05 } };
  const w = world({ office });
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000);
  const [entry] = goodsOf(w);
  const units = entry.items[0].quantity;
  const taxes = w.taxCharges();
  assert.equal(taxes.length, 1);
  assert.equal(taxes[0].amount, -Math.round(units * 10 * 0.15));
});

test("someone else's customs office: the tax is an ISK sink", async () => {
  const office = { itemID: 1000000000001, planetID: BARREN, groupID: 1025, ownerID: OTHER_CORP, corporationID: OTHER_CORP, rate: 0.08, taxRates: { corporation: 0.08 } };
  const w = world({ office });
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000);
  assert.equal(w.taxCharges().length, 1);
  assert.equal(w.calls.credits.length, 0);
});

test("a pilot who cannot pay the tax: the trip fails, the colony keeps its goods and tries again in a day", async () => {
  const w = world();
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(PICKUP_EVERY_MS - 30 * 60 * 1000);
  const before = w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt;
  w.wallet.state.balance = 0;
  await w.run(HOUR);
  assert.equal(goodsOf(w).length, 0);
  assert.equal(w.pickups.recent(CORP)[0].stage, "failed");
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt, before, "nothing was taken");
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.state.activeHull, null);
  // Money again: not before the retry day, then the goods made since (nothing was lost).
  w.wallet.state.balance = 1e9;
  await w.run(HOUR);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  await w.run(DAY + TRIP * 2 + 10 * 60 * 1000);
  assert.equal(goodsOf(w).length, 1);
});

test("factory colony: the two days' inputs are claimed once, never from another claim, import tax charged, output scales with what was found", async () => {
  const w = world({ product: fakes.P3.ROBOTICS });
  const made = w.install({ product: fakes.P3.ROBOTICS });
  assert.equal(made.success, true, made.errorMsg);
  assert.equal(made.data.record.kind, "factory");
  const inputs = made.data.record.inputsPerHour;
  const mech = fakes.P2.MECHANICAL_PARTS;
  const elec = fakes.P2.CONSUMER_ELECTRONICS;
  assert.ok(inputs[mech] > 0 && inputs[elec] > 0);
  await w.run(TRIP * 2 + 10 * 60 * 1000); // the setup trip
  assert.equal(w.calls.consumed.length, 0, "the setup trip claims nothing");
  // A P3 factory fills its storage in 50.7 h (10,500 m3 at 69/h of 3 m3 goods),
  // so the 48 h pickup comes first: the inputs of the 48 h it worked.
  const fill = fillHours(w);
  assert.ok(fill > PICKUP_EVERY_MS / HOUR, `fills in ${fill} hours, after the pickup`);
  const worked = Math.min(fill, PICKUP_EVERY_MS / HOUR);
  const need = (typeID) => Math.ceil(inputs[typeID] * worked - 1e-9);
  // Stacks: exactly the mechanical parts it needs, only half the electronics; one stack is claimed by a delivery.
  w.stacks.set(1, { itemID: 1, typeID: mech, quantity: need(mech) });
  w.stacks.set(2, { itemID: 2, typeID: mech, quantity: 99999 });
  w.stacks.set(3, { itemID: 3, typeID: elec, quantity: Math.floor(need(elec) / 2) });
  w.claimed.add(2);
  await w.run(dueIn(w) - 20 * 60 * 1000, { restarts: true });
  assert.equal(w.calls.consumed.length, 0, "not due before the 48 h pickup");
  await w.run(40 * 60 * 1000, { restarts: true });
  await w.run(TRIP * 2 + 10 * 60 * 1000, { restarts: true });
  const keys = w.calls.consumed.map((call) => call.key);
  assert.equal(new Set(keys).size, keys.length, "each draw once");
  assert.ok(w.calls.consumed.every((call) => call.itemID !== 2), "a stack another delivery holds is left alone");
  // Inputs are claimed in the recipe's ratio: with half the electronics, half the mechanical parts go too.
  assert.equal(w.stacks.get(3).quantity, 0);
  assert.ok(w.stacks.get(1).quantity > need(mech) * 0.25 && w.stacks.get(1).quantity < need(mech) * 0.75, `left: ${w.stacks.get(1).quantity}`);
  const [entry] = goodsOf(w);
  assert.ok(entry, "goods came home");
  const full = Math.floor(made.data.record.perHour * worked + 1e-9);
  assert.ok(entry.items[0].quantity < full * 0.75 && entry.items[0].quantity > full * 0.25, `about half: ${entry.items[0].quantity} of ${full}`);
  const taxes = w.taxCharges();
  assert.deepEqual(taxes.map((call) => call.options.entryTypeID).sort(), [96, 97]);
  assert.equal(new Set(taxes.map((call) => call.options.idempotencyKey)).size, 2);
});

test("a factory colony with no inputs at the base starts no trip", async () => {
  const w = world({ product: fakes.P3.ROBOTICS });
  w.install({ product: fakes.P3.ROBOTICS });
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(PICKUP_EVERY_MS);
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.match(w.pickups.describe(CORP).info[0], /no inputs/);
});

test("a factory colony with only some of its inputs at the base starts no trip and uses none of them up", async () => {
  const w = world({ product: fakes.P3.ROBOTICS });
  w.install({ product: fakes.P3.ROBOTICS });
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  // Plenty of one input, none of the other: a trip would use up the first and make nothing.
  w.stacks.set(1, { itemID: 1, typeID: fakes.P2.MECHANICAL_PARTS, quantity: 99999 });
  await w.run(PICKUP_EVERY_MS);
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.calls.consumed.length, 0, "no input is consumed");
  assert.equal(w.stacks.get(1).quantity, 99999);
  assert.match(w.pickups.describe(CORP).info[0], /no inputs/);
});

// A factory 48 h after its setup trip, with the given stacks at the base; the pickup runs.
async function factoryRun(stackLines, { carry = null } = {}) {
  const w = world({ product: fakes.P3.ROBOTICS });
  const made = w.install({ product: fakes.P3.ROBOTICS });
  const inputs = made.data.record.inputsPerHour;
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  if (carry) {
    const record = colonyOf(w);
    w.repo.write("dynamicCorpPi", `/piColonies/${CORP}/${MEMBER}/${BARREN}`, { ...record, carry: [{ typeID: record.product, quantity: carry }] });
  }
  stackLines.forEach(([typeID, quantity], index) => w.stacks.set(index + 1, { itemID: index + 1, typeID, quantity }));
  await w.run(dueIn(w) - 20 * 60 * 1000);
  await w.run(40 * 60 * 1000);
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  return { w, inputs };
}

test("a factory with an input only partly there uses the inputs in the recipe's ratio and makes what they make", async () => {
  const mech = fakes.P2.MECHANICAL_PARTS;
  const elec = fakes.P2.CONSUMER_ELECTRONICS;
  const { w, inputs } = await factoryRun([[mech, 99999], [elec, 20]]);
  const [entry] = goodsOf(w);
  assert.ok(entry, "goods came home");
  const units = entry.items[0].quantity;
  assert.ok(units > 0);
  const perUnit = (typeID) => inputs[typeID] / colonyOf(w).perHour;
  const used = (typeID, itemID) => (typeID === mech ? 99999 : 20) - w.stacks.get(itemID).quantity;
  assert.equal(used(elec, 2), Math.ceil(units * perUnit(elec) - 1e-9), "the short input is used in full, for the units made");
  assert.equal(used(mech, 1), Math.ceil(units * perUnit(mech) - 1e-9), "the plentiful one only in ratio");
});

test("an input so small that it makes no whole unit: no input is used, no tax is paid, no trip", async () => {
  const { w } = await factoryRun([[fakes.P2.MECHANICAL_PARTS, 99999], [fakes.P2.CONSUMER_ELECTRONICS, 1]]);
  assert.equal(w.calls.consumed.length, 0);
  assert.equal(w.stacks.get(1).quantity, 99999);
  assert.equal(w.stacks.get(2).quantity, 1);
  assert.equal(w.taxCharges().length, 0);
  assert.equal(goodsOf(w).length, 0);
  assert.match(w.pickups.describe(CORP).info[0], /no inputs/);
});

test("a factory with stored goods and too few inputs brings the stored goods home alone: no input used, no import tax", async () => {
  const { w } = await factoryRun([[fakes.P2.MECHANICAL_PARTS, 99999], [fakes.P2.CONSUMER_ELECTRONICS, 1]], { carry: 50 });
  assert.equal(w.calls.consumed.length, 0);
  const [entry] = goodsOf(w);
  assert.equal(entry.items[0].quantity, 50, "the carry only, nothing made without inputs");
  assert.deepEqual(w.taxCharges().map((call) => call.options.entryTypeID), [97], "the export tax only");
});

test("a pilot who can pay the import tax but not both pays nothing; the retry never pays the import tax twice", async () => {
  const w = world({ product: fakes.P3.ROBOTICS });
  const made = w.install({ product: fakes.P3.ROBOTICS });
  const inputs = made.data.record.inputsPerHour;
  for (const [index, typeID] of [fakes.P2.MECHANICAL_PARTS, fakes.P2.CONSUMER_ELECTRONICS].entries()) {
    w.stacks.set(index + 1, { itemID: index + 1, typeID, quantity: Math.ceil(inputs[typeID] * 168) });
  }
  w.options.balanceOf = () => w.wallet.state.balance;
  w.restart();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(dueIn(w) - 30 * 60 * 1000);
  const before = w.taxCharges().length;
  // Enough for the import tax (inputs x 5 x 0.17) but not for both.
  w.wallet.state.balance = 50;
  await w.run(HOUR);
  assert.equal(w.taxCharges().length, before, "no tax was charged");
  assert.equal(w.pickups.recent(CORP)[0].stage, "failed");
  assert.equal([...w.granted.keys()].filter((key) => key.startsWith("pi-back:")).length, 2, "the inputs are back");
});

test("a stack planned by a trip whose inputs are not yet taken is not planned by another", async () => {
  const w = world({ product: fakes.P3.ROBOTICS });
  const made = w.install({ product: fakes.P3.ROBOTICS });
  const inputs = made.data.record.inputsPerHour;
  const mech = fakes.P2.MECHANICAL_PARTS;
  const elec = fakes.P2.CONSUMER_ELECTRONICS;
  w.stacks.set(1, { itemID: 1, typeID: mech, quantity: Math.ceil(inputs[mech] * 168) });
  w.stacks.set(2, { itemID: 2, typeID: elec, quantity: Math.ceil(inputs[elec] * 168) });
  // A second stack of the first input: the pilot's own trip needs both inputs to start.
  w.stacks.set(3, { itemID: 3, typeID: mech, quantity: Math.ceil(inputs[mech] * 168) });
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(dueIn(w) - 20 * 60 * 1000);
  // Another pilot's trip holds stack 1 in its plan; its consume cannot be confirmed.
  const consume = w.options.consume;
  w.options.consume = (request) => (request.key.includes(":other:") ? { success: false, ambiguous: true, errorMsg: "timeout" } : consume(request));
  w.restart();
  w.repo.write("dynamicCorpPi", `/piPickups/${CORP}/other`, { tripID: "other", characterID: MEMBER + 1, stage: "outbound", inputsTaken: false, draws: [{ itemID: 1, typeID: mech, quantity: 5 }] });
  await w.run(40 * 60 * 1000);
  assert.ok(w.calls.consumed.length > 0, "the pilot's own trip took inputs");
  assert.ok(w.calls.consumed.every((call) => call.itemID !== 1), "stack 1 is left to the trip that planned it");
});

test("inputs go back to the office when the trip is given up", async () => {
  const w = world({ product: fakes.P3.ROBOTICS });
  const made = w.install({ product: fakes.P3.ROBOTICS });
  const inputs = made.data.record.inputsPerHour;
  for (const [index, typeID] of [fakes.P2.MECHANICAL_PARTS, fakes.P2.CONSUMER_ELECTRONICS].entries()) {
    w.stacks.set(index + 1, { itemID: index + 1, typeID, quantity: Math.ceil(inputs[typeID] * 168) });
  }
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(dueIn(w) - 30 * 60 * 1000);
  // Out of ISK for the import tax as the pilot arrives.
  w.wallet.state.balance = 0;
  await w.run(HOUR);
  const back = [...w.granted.keys()].filter((key) => key.startsWith("pi-back:"));
  assert.equal(back.length, 2, "both inputs returned, keyed");
  assert.equal(goodsOf(w).length, 0);
});

test("a colony whose level went up pays the upgrade at the next pass, then carries what the old setup made home", async () => {
  const w = world();
  w.install({ ccLevel: 4 });
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const first = w.colonies.get(CORP, MEMBER, BARREN);
  // Before the 48 h pickup is due, so the upgrade is paid rather than the colony picked.
  w.clock.now += DAY;
  const changed = w.install({ ccLevel: 5 });
  assert.equal(changed.success, true);
  assert.equal(changed.data.record.ccLevel, 4, "the old setup runs until the upgrade is paid");
  const pending = changed.data.record.pendingChange;
  assert.equal(pending.ccLevel, 5);
  assert.equal(pending.fee.commandCenter, 6310000 - 4210000, "eve.js's CC upgrade cost from level 4 to 5");
  assert.equal(pending.fee.total, pending.fee.commandCenter + pending.fee.pins);
  const made = w.colonies.accrued(first, w.clock.now);
  await w.pickups.tick(CORP);
  const construction = w.wallet.calls.filter((call) => call.options.entryTypeID === 98);
  assert.equal(construction.length, 2, "the setup and the upgrade");
  assert.equal(construction[1].amount, -pending.fee.total);
  assert.equal(construction[1].options.idempotencyKey, pending.key);
  assert.match(pending.key, new RegExp(`^pi-change:${CORP}:${MEMBER}:${BARREN}:\\d+:1:L5:${fakes.P1.REACTIVE_METALS}$`));
  const upgraded = w.colonies.get(CORP, MEMBER, BARREN);
  assert.deepEqual([upgraded.ccLevel, upgraded.pendingChange, upgraded.changes], [5, null, 1]);
  assert.equal(upgraded.carry.length, 1);
  assert.equal(upgraded.carry[0].typeID, fakes.P1.REACTIVE_METALS);
  assert.equal(upgraded.carry[0].quantity, made, "nothing the old setup made is lost");
  // The next passes do not charge again.
  await w.run(HOUR);
  assert.equal(w.wallet.calls.filter((call) => call.options.entryTypeID === 98).length, 2);
  await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000);
  const [entry] = goodsOf(w);
  assert.ok(entry.items[0].quantity > made, "the carry came home with the new accrual");
  assert.deepEqual(w.colonies.get(CORP, MEMBER, BARREN).carry, []);
  assert.equal(w.wallet.calls.filter((call) => call.options.entryTypeID === 98).length, 2);
});

test("an upgrade the pilot cannot pay waits a day and leaves the colony as it was", async () => {
  const w = world();
  w.install({ ccLevel: 4 });
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  w.install({ ccLevel: 5 });
  w.wallet.state.balance = 1000;
  await w.pickups.tick(CORP);
  let record = w.colonies.get(CORP, MEMBER, BARREN);
  assert.equal(record.ccLevel, 4);
  assert.equal(record.pendingChange.error, "PI_CHANGE_NO_FUNDS");
  assert.ok(w.pickups.describe(CORP).info.some((line) => /not paid \(PI_CHANGE_NO_FUNDS\)/.test(line)));
  const tries = w.wallet.calls.length;
  await w.run(HOUR);
  assert.equal(w.wallet.calls.length, tries, "not tried again before the day is up");
  w.wallet.state.balance = 1e9;
  await w.run(DAY);
  record = w.colonies.get(CORP, MEMBER, BARREN);
  assert.equal(record.ccLevel, 5);
  assert.equal(new Set(w.wallet.charges().map(([key]) => key)).size, w.wallet.charges().length);
});

test("a colony that is due is picked up before its upgrade is paid", async () => {
  const w = world();
  w.install({ ccLevel: 4 });
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  w.clock.now = w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt + PICKUP_EVERY_MS;
  w.install({ ccLevel: 5 });
  const construction = () => w.wallet.calls.filter((call) => call.options.entryTypeID === 98).length;
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true, "the pickup started");
  assert.equal(construction(), 1, "not paid while the trip is out");
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  assert.equal(goodsOf(w).length, 1);
  assert.equal(construction(), 2, "paid once the trip is home");
  const record = w.colonies.get(CORP, MEMBER, BARREN);
  assert.equal(record.ccLevel, 5);
  assert.ok(record.lastPickup && record.lastPickup.carried > 0);
});

test("a finished pickup is kept on the colony for the Planets card", async () => {
  const w = world();
  w.install();
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN).lastPickup, undefined, "the setup trip is not a pickup");
  await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000);
  const line = w.pickups.recent(CORP)[0];
  const kept = w.colonies.get(CORP, MEMBER, BARREN).lastPickup;
  assert.deepEqual(kept, {
    at: line.atMs,
    carried: line.goods.reduce((sum, good) => sum + good.quantity, 0),
    tax: line.tax.import + line.tax.export,
    real: false,
  });
  assert.ok(kept.carried > 0 && kept.tax > 0);
});

test("the pickup is recorded in the member's history", async () => {
  const statsHooks = require("../src/_secondary/playerCorporations/stats/statsHooks");
  const { createMemberStats, setActiveMemberStats } = require("../src/_secondary/playerCorporations/stats/memberStats");
  const repo = fakes.memoryRepo();
  const stats = createMemberStats({ repo, table: "stats", now: () => T0, setTimer: () => null });
  setActiveMemberStats(stats);
  try {
    const w = world();
    w.install();
    await w.run(TRIP * 2 + 10 * 60 * 1000);
    await w.run(PICKUP_EVERY_MS + TRIP * 2 + 10 * 60 * 1000);
    const view = stats.describe(CORP, MEMBER, { range: 7 });
    assert.ok(view.totals.pi.pickups >= 1);
    assert.ok(view.totals.pi.units > 0);
    assert.ok(view.totals.pi.tax > 0);
    assert.ok(view.totals.pi.runs[fakes.P1.REACTIVE_METALS] > 0);
    assert.ok(view.events.some((event) => /PI pickup/.test(event.text)));
    assert.equal(typeof statsHooks.recordPi, "function");
  } finally {
    setActiveMemberStats(null);
  }
});

test("member ledger: a pilot held by another kind starts nothing; the pi hold is taken before the setup fee and lasts the trip", async () => {
  const w = world();
  w.install();
  const ledger = createMemberLedger({ repo: w.repo, table: "dynamicCorpPi", now: () => w.clock.now });
  w.options.ledger = ledger;
  w.restart();
  // On a courier contract (its ledger hold): no trip, no setup fee.
  assert.equal(ledger.claim(CORP, MEMBER, { kind: "courier", ref: "courier:1" }).success, true);
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.wallet.calls.length, 0, "no setup fee while held");
  assert.equal(ledger.holder(CORP, MEMBER).ref, "courier:1", "the other hold is left alone");
  ledger.release(CORP, MEMBER, "courier:1");
  // A pickup that does not start (a player in the system) lets the pilot go again.
  w.state.present = true;
  await w.pickups.tick(CORP);
  assert.equal(ledger.isFree(CORP, MEMBER), true);
  w.state.present = false;
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true);
  assert.deepEqual([ledger.holder(CORP, MEMBER).kind, ledger.holder(CORP, MEMBER).ref], ["pi", `pi:${MEMBER}:${BARREN}`]);
  assert.deepEqual(w.pickups.active(CORP).map((entry) => [entry.memberID, entry.ref]), [[MEMBER, `pi:${MEMBER}:${BARREN}`]]);
  await w.run(TRIP * 2 + 5 * 60 * 1000);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(ledger.isFree(CORP, MEMBER), true, "released when the trip closes");
});

test("member ledger: a pilot on a fleet op starts no trip and pays no setup fee", async () => {
  const w = world();
  w.install();
  const ledger = createMemberLedger({ repo: w.repo, table: "dynamicCorpPi", now: () => w.clock.now });
  w.options.ledger = ledger;
  w.restart();
  assert.equal(ledger.claim(CORP, MEMBER, { kind: "op", ref: `op:${CORP}-1:${MEMBER}` }).success, true);
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.wallet.calls.length, 0, "no setup fee while the pilot is on the op");
  assert.equal(ledger.holder(CORP, MEMBER).kind, "op", "its op hold is left alone");
});

// Work queue step 3: the due pickups as orders on the queue.
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");

function queuedPi(w, { claimLog = null } = {}) {
  const base = createMemberLedger({ repo: w.repo, table: "dynamicCorpPi", now: () => w.clock.now });
  const ledger = { ...base, claim: (corpID, memberID, request) => {
    if (claimLog) claimLog.push(request.ref);
    return base.claim(corpID, memberID, request);
  } };
  const members = () => [{ ...w.member, career: "industrialist", sub: "hauler", isPiPilot: true }];
  const queue = createWorkQueue({ repo: w.repo, table: "dynamicCorpPi", ledger, members, now: () => w.clock.now, log: { warn() {}, info() {} } });
  w.options.ledger = ledger;
  w.options.queue = queue;
  w.restart();
  return { ledger, base, queue };
}

test("work queue: a due colony is a high order for its own pilot, handed out under the pi:<char>:<planet> hold", async () => {
  const w = world();
  w.install();
  const { base, queue } = queuedPi(w);
  await w.pickups.tick(CORP);
  // tick publishes; it does not start the trip.
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.wallet.calls.length, 0);
  const [order] = queue.list(CORP);
  assert.deepEqual([order.orderID, order.type, order.priority, order.state], [`pi:${MEMBER}:${BARREN}`, "pi", "high", "open"]);
  assert.deepEqual([order.needs.onlyMemberID, order.needs.roles], [MEMBER, ["pi"]]);
  const out = await queue.dispatch(CORP, { types: ["pi"] });
  assert.equal(out.assigned.length, 1);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true);
  assert.equal(queue.get(CORP, order.orderID).state, "assigned");
  assert.deepEqual([base.holder(CORP, MEMBER).kind, base.holder(CORP, MEMBER).ref], ["pi", `pi:${MEMBER}:${BARREN}`]);
  // Started: not listed again, so the next publish adds nothing.
  await w.pickups.tick(CORP);
  assert.equal(queue.list(CORP).length, 1);
  await queue.dispatch(CORP, { types: ["pi"] });
  assert.equal(queue.list(CORP).length, 1);
  // The trip closes: the order is done and the pilot free.
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  await queue.dispatch(CORP, { types: ["pi"] });
  assert.deepEqual(queue.list(CORP), []);
  assert.equal(base.isFree(CORP, MEMBER), true);
});

test("work queue: the pilot is claimed before the setup fee is paid", async () => {
  const w = world();
  w.install();
  const seen = [];
  const claimLog = [];
  const { base, queue } = queuedPi(w, { claimLog });
  w.options.colonies = { ...w.colonies, paySetup: (...args) => {
    seen.push([claimLog.length, base.holder(CORP, MEMBER) && base.holder(CORP, MEMBER).ref]);
    return w.colonies.paySetup(...args);
  } };
  w.restart();
  await w.pickups.tick(CORP);
  await queue.dispatch(CORP, { types: ["pi"] });
  assert.deepEqual(seen, [[1, `pi:${MEMBER}:${BARREN}`]]);
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN).setupPaid, true);
});

test("work queue: waiting since the pickup became due; a retry counts from its retry time", async () => {
  const w = world({ balance: 1000 });
  w.install();
  const { queue } = queuedPi(w);
  // The unpaid setup is due at once: stamped by the queue when first listed.
  await w.pickups.tick(CORP);
  assert.equal(queue.list(CORP)[0].readySinceMs, w.clock.now);
  w.clock.now += 5 * 60 * 1000;
  await queue.dispatch(CORP, { types: ["pi"] });
  const retryAt = w.colonies.get(CORP, MEMBER, BARREN).setupRetryAt;
  assert.ok(retryAt > w.clock.now, "the unpaid setup is retried later");
  assert.equal(queue.get(CORP, `pi:${MEMBER}:${BARREN}`).state, "open", "back open after the failed start");
  // Paid colony: due two days after the setup (storage permitting).
  const paid = world();
  paid.install();
  await paid.run(TRIP * 2 + 10 * 60 * 1000);
  const q2 = queuedPi(paid);
  paid.clock.now += PICKUP_EVERY_MS;
  await paid.pickups.tick(CORP);
  const record = paid.colonies.get(CORP, MEMBER, BARREN);
  assert.equal(q2.queue.list(CORP)[0].readySinceMs, paid.colonies.nextPickupAt(record));
  // A pickup deferred after a failure counts from the retry time.
  paid.colonies.deferPickup(CORP, MEMBER, BARREN, paid.clock.now + DAY);
  paid.clock.now += DAY + STEP;
  await paid.pickups.tick(CORP);
  assert.equal(q2.queue.list(CORP)[0].readySinceMs, paid.colonies.get(CORP, MEMBER, BARREN).pickupRetryAt);
});

test("work queue: no PI ship at the base is the order's blocked reason and starts nothing", async () => {
  const w = world({ noShip: true });
  w.install();
  const { queue } = queuedPi(w);
  await w.pickups.tick(CORP);
  await queue.dispatch(CORP, { types: ["pi"] });
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.wallet.calls.length, 0, "no setup fee without a trip");
  assert.deepEqual(queue.list(CORP), [], "a colony its pilot cannot fly is not work to wait for");
  assert.match(w.pickups.describe(CORP).info[0], /has no PI ship at its base/);
});

test("work queue: a pilot with no home station has no order, only a note; a ship at its base brings the order", async () => {
  const w = world();
  w.install();
  const { queue } = queuedPi(w);
  const home = w.member.homeStationID;
  w.member.homeStationID = 0;
  await w.pickups.tick(CORP);
  assert.deepEqual(queue.list(CORP), []);
  assert.match(w.pickups.describe(CORP).info.join(" "), /has no home station/);
  w.member.homeStationID = home;
  await w.pickups.tick(CORP);
  assert.equal(queue.list(CORP).length, 1);
});

test("work queue: a pilot busy with another trip keeps its due colony on the queue, with no note", async () => {
  const w = world();
  w.install();
  const { queue, base } = queuedPi(w);
  // Held by another system, its PI ship away: busy, not unable to fly.
  base.claim(CORP, MEMBER, { kind: "haul", ref: "haul:1", label: "haul" });
  w.state.hull = null;
  await w.pickups.tick(CORP);
  assert.equal(queue.list(CORP).length, 1);
  assert.equal(w.pickups.describe(CORP).info.length, 0);
});

test("work queue: a setup that could not be paid waits out its retry off the queue", async () => {
  const w = world({ balance: 1000 });
  w.install();
  const { queue } = queuedPi(w);
  await w.pickups.tick(CORP);
  await queue.dispatch(CORP, { types: ["pi"] });
  assert.ok(w.colonies.get(CORP, MEMBER, BARREN).setupRetryAt > w.clock.now);
  await w.pickups.tick(CORP);
  assert.deepEqual(queue.list(CORP), [], "no order until the retry time");
});

test("work queue: a player in the system sends the pilot back with a note, the order stays open", async () => {
  const w = world();
  w.install();
  const { queue, base } = queuedPi(w);
  w.state.present = true;
  await w.pickups.tick(CORP);
  await queue.dispatch(CORP, { types: ["pi"] });
  assert.equal(base.isFree(CORP, MEMBER), true);
  assert.equal(queue.list(CORP)[0].state, "open");
  assert.match(w.pickups.describe(CORP).info[0], /a player is in the system/);
  w.state.present = false;
  await queue.dispatch(CORP, { types: ["pi"] });
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true);
});

test("work queue: a pilot held by another kind keeps its hold and the order waits", async () => {
  const w = world();
  w.install();
  const { queue, base } = queuedPi(w);
  assert.equal(base.claim(CORP, MEMBER, { kind: "courier", ref: "courier:1" }).success, true);
  await w.pickups.tick(CORP);
  await queue.dispatch(CORP, { types: ["pi"] });
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.wallet.calls.length, 0, "no setup fee while held");
  assert.equal(base.holder(CORP, MEMBER).ref, "courier:1");
  assert.equal(queue.list(CORP)[0].state, "open");
});

test("work queue: a colony dropped mid-trip keeps its pilot held until the trip closes", async () => {
  const w = world();
  w.install();
  const { base, queue } = queuedPi(w);
  await w.pickups.tick(CORP);
  await w.pickups.dispatch(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true);
  assert.equal(w.colonies.remove(CORP, MEMBER, BARREN), true);
  await w.pickups.dispatch(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true, "the trip still flies");
  assert.equal(queue.get(CORP, `pi:${MEMBER}:${BARREN}`).state, "assigned", "not settled while its trip flies");
  assert.deepEqual([base.holder(CORP, MEMBER).kind, base.holder(CORP, MEMBER).ref], ["pi", `pi:${MEMBER}:${BARREN}`]);
});

test("work queue: a colony due for over a day is picked up before its change is paid", async () => {
  const w = world();
  w.install({ ccLevel: 4 });
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const { queue } = queuedPi(w);
  w.clock.now = w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt + PICKUP_EVERY_MS + 2 * DAY;
  w.install({ ccLevel: 5 });
  const construction = () => w.wallet.calls.filter((call) => call.options.entryTypeID === 98).length;
  await w.pickups.tick(CORP);
  assert.equal(construction(), 1, "the tick only publishes");
  await w.pickups.dispatch(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true, "the pickup started");
  assert.equal(queue.get(CORP, `pi:${MEMBER}:${BARREN}`).state, "assigned");
  assert.equal(construction(), 1, "not paid while the trip is out");
});

// #485 review 25: taking a factory's inputs is on disk at once (itemStore's
// receipt fence), so the trip row that names them must reach disk first, or a
// kill loses the inputs with no trip to return them.
test("a factory trip is on disk before its inputs are taken; a failed fence takes nothing until the next pass", async () => {
  const w = world({ product: fakes.P3.ROBOTICS });
  const made = w.install({ product: fakes.P3.ROBOTICS });
  assert.equal(made.success, true, made.errorMsg);
  await w.run(TRIP * 2 + 10 * 60 * 1000); // the setup trip
  const inputs = made.data.record.inputsPerHour;
  for (const [index, typeID] of Object.keys(inputs).map(Number).entries()) {
    w.stacks.set(index + 1, { itemID: index + 1, typeID, quantity: 99999 });
  }
  const order = [];
  let fenceOk = false;
  w.repo.flushTableSync = (table) => { order.push(`flush:${table}`); return { success: fenceOk }; };
  const consume = w.options.consume;
  w.options.consume = (request) => { order.push("consume"); return consume(request); };
  w.restart();
  await w.run(dueIn(w) + 20 * 60 * 1000);
  assert.ok(order.length > 0 && order.every((step) => step.startsWith("flush:")), "nothing taken while the trip is not on disk");
  fenceOk = true;
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const first = order.indexOf("consume");
  assert.ok(first > 0, "inputs taken once the trip is on disk");
  assert.ok(order[first - 1].startsWith("flush:"), "the flush comes right before the first take");
  const keys = w.calls.consumed.map((call) => call.key);
  assert.equal(new Set(keys).size, keys.length, "each draw once");
});

// ---- a colony its pilot is not sent to ---------------------------------

test("a colony under the PI ship's floor, out of reach, or of a member who is no PI pilot now, gets no trip and says why; once it is neither it is picked up", async () => {
  for (const [set, words] of [
    [(w, on) => { w.member.isPiPilot = !on; }, /PI colonies waiting: Test I \(no PI pilot now\)/],
    [(w, on) => { w.options.belowFloor = () => on; }, /PI colonies waiting: Test I \(under the PI ship's security floor\)/],
    [(w, on) => { w.options.jumps = () => (on ? NaN : 2); }, /PI colonies waiting: Test I \(cannot be reached\)/],
  ]) {
    const w = world();
    w.install();
    await w.run(TRIP * 2 + 10 * 60 * 1000);
    w.clock.now += PICKUP_EVERY_MS;
    set(w, true);
    w.restart();
    await w.pickups.tick(CORP);
    assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
    assert.match(w.pickups.describe(CORP).info.join(" "), words);
    set(w, false);
    w.restart();
    await w.pickups.tick(CORP);
    assert.equal(w.pickups.isBusy(CORP, MEMBER), true);
  }
});

test("work queue: no order for a colony under the PI ship's floor, nor for a member who is no PI pilot now; a setup is not paid for either", async () => {
  for (const [set, words] of [
    [(w, on) => { w.options.belowFloor = () => on; }, /security floor/],
    [(w, on) => { w.member.isPiPilot = !on; }, /no PI pilot now/],
  ]) {
    const w = world();
    w.install();
    set(w, true);
    const { queue } = queuedPi(w);
    await w.pickups.tick(CORP);
    assert.deepEqual(queue.list(CORP), []);
    assert.match(w.pickups.describe(CORP).info.join(" "), words);
    assert.equal(w.wallet.calls.length, 0);
    set(w, false);
    w.restart();
    await w.pickups.tick(CORP);
    assert.equal(queue.list(CORP).length, 1);
  }
});

test("a change of a resting colony is not paid, and is once it no longer rests", async () => {
  const w = world();
  w.install({ ccLevel: 4 });
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  const charges = () => w.wallet.calls.filter((call) => call.options.entryTypeID === 98).length;
  const before = charges();
  w.install({ ccLevel: 5 });
  assert.ok(colonyOf(w).pendingChange);
  for (const set of [(on) => { w.options.belowFloor = () => on; }, (on) => { w.member.isPiPilot = !on; }]) {
    set(true);
    w.restart();
    await w.pickups.tick(CORP);
    assert.equal(charges(), before);
    assert.match(w.pickups.describe(CORP).info.join(" "), /PI colonies waiting: Test I/);
    set(false);
  }
  const { pickups } = w;
  w.restart();
  assert.notEqual(w.pickups, pickups);
  await w.pickups.tick(CORP);
  assert.equal(charges(), before + 1);
  assert.equal(colonyOf(w).ccLevel, 5);
});

test("resting colonies take one line of the notes, whatever their number, and leave room for the others", async () => {
  const w = world({ noShip: true });
  const record = w.install().data.record;
  for (let i = 1; i <= 12; i += 1) {
    w.repo.write("dynamicCorpPi", `/piColonies/${CORP}/${MEMBER}/${BARREN + 100 + i}`, { ...record, planetID: BARREN + 100 + i, solarSystemID: 999 });
  }
  w.options.belowFloor = (corporationID, systemID) => systemID === 999;
  w.restart();
  await w.pickups.tick(CORP);
  const { info } = w.pickups.describe(CORP);
  assert.equal(info.length, 2);
  assert.match(info[0], /^PI colonies waiting: planet \d+, planet \d+, planet \d+ and 9 more \(under the PI ship's security floor\)$/);
  assert.match(info[1], /no PI ship at its base/);
});

// ---- 1.0.1 B4-2: PI trip money keys (M9: A3.5, A3-N3) ----

function factoryWorld(office) {
  const w = world({ product: fakes.P3.ROBOTICS, office });
  const made = w.install({ product: fakes.P3.ROBOTICS });
  const inputs = made.data.record.inputsPerHour;
  for (const [index, typeID] of [fakes.P2.MECHANICAL_PARTS, fakes.P2.CONSUMER_ELECTRONICS].entries()) {
    w.stacks.set(index + 1, { itemID: index + 1, typeID, quantity: Math.ceil(inputs[typeID] * 168) });
  }
  w.restart();
  return w;
}
const importKeys = (w, prefix) => w.wallet.charges().filter(([key]) => key.startsWith(prefix) && key.includes(":import"));

test("101 M9 A3.5: a trip that aborts after the import tax was charged: the next trip never charges the pilot's import tax again", async () => {
  const office = { itemID: 1000000000001, planetID: BARREN, groupID: 1025, ownerID: CORP, corporationID: CORP, rate: 0.05, taxRates: { corporation: 0.05 } };
  const w = factoryWorld(office);
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(dueIn(w) - 30 * 60 * 1000);
  // The export charge is refused once the import tax has landed: the trip aborts.
  const real = w.wallet.walletState.adjustCharacterBalanceAsync;
  let refuseExport = true;
  w.wallet.walletState.adjustCharacterBalanceAsync = async (characterID, amount, options = {}) => (refuseExport && String(options.idempotencyKey).includes(":export")
    ? { success: false, errorMsg: "INSUFFICIENT_FUNDS" } : real(characterID, amount, options));
  await w.run(2 * HOUR);
  assert.equal(w.pickups.recent(CORP)[0].stage, "failed", "the trip aborted");
  assert.equal(importKeys(w, "pi-tax:").length, 1, "the import tax was charged once so far");
  refuseExport = false;
  await w.run(2 * DAY);
  assert.equal(w.pickups.recent(CORP)[0].stage, "done", "the next trip went through");
  assert.equal(importKeys(w, "pi-tax:").length, 1, "the pilot paid the import tax once for the pickup, not once a trip: " + JSON.stringify(w.wallet.charges()));
  const credits = w.calls.credits.filter((call) => call.options.idempotencyKey.startsWith("pi-credit:") && call.options.idempotencyKey.includes(":import"));
  assert.equal(new Set(credits.map((call) => call.options.idempotencyKey)).size, 1, "one credit key: the corp keeps its credit, once");
});

test("101 M9 A3-N3: a corp credit that never lands before the trip aborts is paid once by the next trip, and the pilot is not charged again", async () => {
  const office = { itemID: 1000000000001, planetID: BARREN, groupID: 1025, ownerID: CORP, corporationID: CORP, rate: 0.05, taxRates: { corporation: 0.05 } };
  const w = factoryWorld(office);
  await w.run(TRIP * 2 + 10 * 60 * 1000);
  await w.run(dueIn(w) - 30 * 60 * 1000);
  w.state.creditRefuses = true;
  await w.run(HOUR * 3);
  assert.equal(w.pickups.recent(CORP)[0].stage, "failed", "the trip aborted: the credit never landed");
  assert.equal(importKeys(w, "pi-tax:").length, 1, "charged once");
  w.state.creditRefuses = false;
  await w.run(2 * DAY);
  assert.equal(w.pickups.recent(CORP)[0].stage, "done");
  assert.equal(importKeys(w, "pi-tax:").length, 1, "the retry does not charge again: " + JSON.stringify(w.wallet.charges()));
  const landed = w.calls.credits.filter((call) => call.options.idempotencyKey.includes(":import") && call.options.idempotencyKey.startsWith("pi-credit:"));
  assert.equal(new Set(landed.map((call) => call.options.idempotencyKey)).size, 1, "the credit lands under one key");
});
