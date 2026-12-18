"use strict";
// b27 Card 2: pirates buy from sell orders with their own haulers (DESIGN-b27-pirate-haulers-20261116 sec. 10-15,
// VERDICT-b27-pirate-haulers-design-20261116 must-fix 1-5).
//   - one shared mark (Card 1's job ID prefix); the route kind rides on it: station-collection:escorted:home:<uuid> =
//     a pirate pick-up inside its own null-sec home claim (no escort), the plain escorted prefix = low-sec (escort);
//   - reserve: pirate buyers only with the Card 2 switch (which needs Card 1's); home first, then low-sec with a free
//     same-faction pirate escort wing (the shipment call's own roster predicate); cap, cool-off, red system, price;
//   - daily spend cap per pirate faction: percent of spendable cash fixed at the first attempt of the world day,
//     counted once with the job, refunds give nothing back; 0 % = no pirate pick-ups;
//   - stage 21: OFF = pirates skip as in b24; ON = no same-station pirate buy, no imports state, home-offer counter.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const escorted = require("../src/_secondary/marketEscortedRoutes");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createStationCollection, publicRouteAllowed, COLLECTION_STALL_MS } = require("../src/space/npc/ambientTraffic/livingStationCollection");
const protection = require("../src/space/npc/ambientTraffic/livingSpecialtyProtection");

const pirate = owners.EMPLOYERS.find(row => row.pirate && row.factionID === 500010);
const otherPirate = owners.EMPLOYERS.find(row => row.pirate && row.factionID !== 500010);
const empire = owners.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry" && row.factionID === 500001);
const empireEscort = owners.EMPLOYERS.find(row => !row.pirate && row.specialty === "escort" && row.factionID === 500001);
// Systems: 10, 11 = the pirate's null-sec claim; 2 = low-sec; 3 = other null-sec; 1 = high-sec.
const home = 60000010, claim2 = 60000011, low = 60000002, nul = 60000003, high = 60000001;
const CLAIM = [10, 11];
const MIN = 60_000, H = 3_600_000, DAY = 86_400_000;
const PON = { giveUpMs: 30 * MIN, perFaction: 2, cooloffMs: 24 * H, pirates: true, pirateDailyPercent: 1 };

function fixture({ settings = PON, haulers = 1, wings = 0, police = 0, spendableISK = 1_000_000, refusePurchase = null,
  ...overrides } = {}) {
  const state = { jobs: {}, stationTrades: {} };
  const living = { actors: {}, flights: {} };
  for (let i = 0; i < haulers; i++) {
    living.actors[`carrier${i}`] = { role: "hauler" };
    living.flights[`hauler${i}`] = { flightID: `hauler${i}`, family: "hauler", actorIDs: [`carrier${i}`], phase: "docked",
      stationID: home, currentSystemID: 10, currentNodeIndex: 0, homeCorporationID: pirate.corporationID };
  }
  for (let i = 0; i < wings; i++) {
    living.flights[`wing${i}`] = { flightID: `wing${i}`, family: "escort", coverageRole: "escort", actorIDs: [`guard${i}`],
      phase: "docked", stationID: home, currentSystemID: 10, homeCorporationID: pirate.corporationID };
  }
  for (let i = 0; i < police; i++) {
    living.flights[`police${i}`] = { flightID: `police${i}`, family: "police", actorIDs: [`cop${i}`], phase: "docked",
      stationID: home, currentSystemID: 10, homeCorporationID: pirate.corporationID };
  }
  const flight = living.flights.hauler0;
  const funds = { factionID: pirate.factionID, cashISK: 100, escrowISK: 0 };
  let fills = 0;
  const systems = { 1: 0.9, 2: 0.3, 3: -0.3, 10: -0.4, 11: -0.5 };
  const stationSystem = { [home]: 10, [claim2]: 11, [low]: 2, [nul]: 3, [high]: 1 };
  const world = { getStationByID: id => stationSystem[id] ? { stationID: id, solarSystemID: stationSystem[id],
    corporationID: id === home ? pirate.corporationID : 1000045 } : null,
    getSolarSystemByID: id => systems[id] === undefined ? null : { solarSystemID: Number(id), security: systems[id] } };
  const routePlanner = { buildRouteSpec: (from, to) => ({ systemIDs: [from.systemID, to.systemID],
    endpointStationIDs: [from.stationID, to.stationID], allowedLogisticsClasses: ["feeder"] }),
    routeSupportsProfile: () => true };
  const pool = { credit: () => ({ success: true }) };
  const closed = [], logs = [];
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => funds,
    pool, market: async () => {}, canUseStation: (_, id) => id === home, log: line => logs.push(line),
    purchase: async row => {
      if (refusePurchase) throw Error(refusePurchase);                    // the seller refuses the buy at arrival
      fills++; return { quantity: row.quantity, price: row.price };
    } });
  const make = extra => createStationCollection({ state, world, routePlanner,
    ledger: { factionAccess: { authorize: (_, stationID) => stationID === home } },
    getDockedStationID: f => f.phase === "docked" ? f.stationID : 0,
    getFlightLogisticsProfile: () => ({ capacityM3: 20, maximumCargoValueISK: 100 }),
    assignRoute: (f, route) => { f.route = route; f.routeID = route.routeID; return true; },
    markFlight: () => {}, checkpoint: () => {},
    completeJob: (job, f, status) => { closed.push(status); job.status = status; if (f) f.freightJobID = null; },
    exchange: () => exchange, routeFlyable: () => true, escortedRoutes: () => settings, dangerRed: () => false,
    // #594: the fixture world has no territory map; every high-sec system counts as the faction's own here.
    ownHighsec: () => true,
    pirateClaim: () => CLAIM, log: line => logs.push(line), ...overrides, ...extra });
  const input = { corporationID: pirate.corporationID, stationID: claim2, destinationStationID: home,
    quantity: 10, typeID: 34, typeName: "Tritanium", volume: 2, price: 3, orderID: "offer", priceLimit: 10, spendableISK };
  return { state, living, flight, funds, world, collection: make({}), make, exchange, input, closed, logs,
    get fills() { return fills; } };
}
async function reserveAndBuy(f, nowMs = 1_000, input = f.input) {
  const notes = {};
  const reserved = f.collection.reserve(input, f.living, nowMs, notes);
  assert.ok(reserved, `reserved (${notes.escortBlocker || notes.blocker || "no blocker"})`);
  const { priceLimit, spendableISK, ...buy } = input;
  void priceLimit; void spendableISK;
  const row = await f.exchange.buy({ ...buy, quantity: reserved.quantity, collection: { jobID: reserved.jobID } });
  return { row, job: f.state.jobs[reserved.jobID], reserved };
}
const refused = (f, input, nowMs = 1) => {
  const notes = {};
  assert.equal(f.collection.reserve(input, f.living, nowMs, notes), null);
  return notes.escortBlocker || notes.blocker || null;
};
const balanced = f => { assert.equal(f.funds.cashISK, 100, "cash restored"); assert.equal(f.funds.escrowISK, 0, "no escrow left"); };
const route = (id, systemIDs, endpointStationIDs) => ({ collectionJobID: id, systemIDs, endpointStationIDs });
const pirateFlight = id => ({ flightID: "p", family: "hauler", actorIDs: ["c"], homeCorporationID: pirate.corporationID, freightJobID: id });

// ---- the mark and the route kind (must-fix 1 and 5) ---------------------------------------------------------------

test("route kind: the home sub-prefix is tested first; both kinds are the one shared mark", () => {
  const homeID = `${escorted.HOME_PREFIX}abc`, lowID = `${escorted.JOB_PREFIX}abc`;
  assert.ok(homeID.startsWith(escorted.JOB_PREFIX), "home rides on Card 1's prefix");
  assert.equal(escorted.routeKind(homeID), "home");
  assert.equal(escorted.routeKind(lowID), "lowsec");
  assert.equal(escorted.routeKind("station-collection:abc"), null);
  assert.equal(escorted.routeKind(undefined), null);
  assert.equal(escorted.isEscortedJobID(homeID), true, "census, cap, cool-off and lines key on the shared mark");
  assert.equal(escorted.isEscortedRoute({ collectionJobID: homeID }), true);
});

test("factionAllowed: pirates only when the Card 2 switch is passed in; empires as in Card 1", () => {
  assert.equal(escorted.factionAllowed(pirate), false);
  assert.equal(escorted.factionAllowed(pirate, { pirates: false }), false);
  assert.equal(escorted.factionAllowed(pirate, { pirates: true }), true);
  assert.equal(escorted.factionAllowed(empire), true);
  assert.equal(escorted.factionAllowed(empire, { pirates: true }), true);
  assert.equal(escorted.factionAllowed(null, { pirates: true }), false);
});

test("routeAllowed: home = inside the claim only; pirate low-sec = claim or low-sec, never high-sec or other null-sec", () => {
  const { world } = fixture();
  const claimed = new Set(CLAIM);
  const allowed = (kind, systemIDs, extra = {}) => escorted.routeAllowed({ world, kind, systemIDs, claimed, pirate: true, ...extra });
  assert.equal(allowed("home", [10, 11]), true);
  assert.equal(allowed("home", [10, 2]), false, "home route leaves the claim into low-sec");
  assert.equal(allowed("home", [10, 3]), false, "home route into other null-sec");
  assert.equal(allowed("home", [10, 11], { claimed: null }), false, "no claim known = no home route");
  assert.equal(allowed("home", [10, 11], { pirate: false }), false, "a home route is pirate-only");
  assert.equal(allowed("home", Array(14).fill(10)), false, "over 12 jumps");
  assert.equal(allowed("lowsec", [10, 2]), true);
  assert.equal(allowed("lowsec", [10, 2, 1]), false, "high-sec");
  assert.equal(allowed("lowsec", [10, 3, 2]), false, "other null-sec");
  assert.equal(allowed("lowsec", [10, 2], { claimed: null }), false, "no claim: its own null-sec start is not admitted");
  assert.equal(allowed("lowsec", [2, 2], { claimed: null }), true, "no claim: low-sec only");
  assert.equal(allowed("other", [10, 11]), false);
  // An empire low-sec route is Card 1's rule, unchanged: high-sec + low-sec, never null-sec.
  assert.equal(escorted.routeAllowed({ world, kind: "lowsec", systemIDs: [1, 2] }), true);
  assert.equal(escorted.routeAllowed({ world, kind: "lowsec", systemIDs: [1, 2, 3] }), false);
});

test("publicRouteAllowed: a pirate home route runs through its claim; leaving it, empire flights and unmarked IDs refused", () => {
  const { world } = fixture();
  const homeID = `${escorted.HOME_PREFIX}x`, lowID = `${escorted.JOB_PREFIX}x`;
  const ok = (flight, r, claimed = CLAIM) => publicRouteAllowed({ world, flight, route: r, claimed, atWar: () => false });
  assert.equal(ok(pirateFlight(homeID), route(homeID, [10, 11], [home, claim2])), true);
  assert.equal(ok(pirateFlight(homeID), route(homeID, [10, 11], [home, claim2]), null), false, "no claim passed");
  assert.equal(ok(pirateFlight(homeID), route(homeID, [10, 2], [home, low])), false, "home kind into low-sec");
  assert.equal(ok(pirateFlight(lowID), route(lowID, [10, 2], [home, low])), true);
  assert.equal(ok(pirateFlight(lowID), route(lowID, [10, 3], [home, nul])), false, "other null-sec");
  assert.equal(ok(pirateFlight(lowID), route(lowID, [10, 1], [home, high])), false, "high-sec");
  const plain = "station-collection:x";
  assert.equal(ok(pirateFlight(plain), route(plain, [10, 11], [home, claim2])), false, "an unmarked route admits no pirate");
  // A home-kind ID on an empire flight is refused; Card 1's low-sec route still refuses null-sec.
  const empireFlight = id => ({ ...pirateFlight(id), homeCorporationID: empire.corporationID });
  assert.equal(ok(empireFlight(homeID), route(homeID, [1, 2], [high, low])), false);
  assert.equal(ok(empireFlight(lowID), route(lowID, [1, 2], [high, low])), true);
  assert.equal(ok(empireFlight(lowID), route(lowID, [1, 2, 3], [high, nul])), false);
});

test("step 0: the default at-war test does not refuse a pirate pick-up (NPC pirate corporations have no wars)", () => {
  const { world } = fixture();
  const homeID = `${escorted.HOME_PREFIX}x`;
  assert.equal(publicRouteAllowed({ world, flight: pirateFlight(homeID), route: route(homeID, [10, 11], [home, claim2]),
    claimed: CLAIM }), true);
});

// ---- census: the shipment call's own predicate (must-fix 2) ------------------------------------------------------

test("census: a pirate escort wing counts, pirate police and a pirate hauler do not; an empire Escort Corps wing still counts", () => {
  const flights = {
    wing: { family: "escort", coverageRole: "escort", phase: "docked", actorIDs: ["a"], homeCorporationID: pirate.corporationID },
    convoy: { family: "convoy", roleSequence: ["escort", "escort"], phase: "docked", actorIDs: ["b"], homeCorporationID: pirate.corporationID },
    mixed: { family: "convoy", roleSequence: ["escort", "hauler"], phase: "docked", actorIDs: ["c"], homeCorporationID: pirate.corporationID },
    police: { family: "police", phase: "docked", actorIDs: ["d"], homeCorporationID: pirate.corporationID },
    hauler: { family: "hauler", phase: "docked", actorIDs: ["e"], homeCorporationID: pirate.corporationID },
    away: { family: "escort", coverageRole: "escort", phase: "warping", actorIDs: ["f"], homeCorporationID: pirate.corporationID },
    empireWing: { family: "escort", phase: "docked", actorIDs: ["g"], homeCorporationID: empireEscort.corporationID },
  };
  const rows = escorted.census({ flights }, {});
  assert.equal(rows.get(pirate.factionID).free, 2, "the all-escort wing and the all-escort convoy");
  assert.equal(rows.get(empire.factionID).free, 1);
  assert.equal(protection.guards(flights.wing, "traffic_escort"), true, "the same wings the shipment roster accepts");
  assert.equal(protection.guards(flights.police, "traffic_escort"), true, "police answer guard calls, not the escort reserve");
  assert.equal(protection.employer(flights.police), null);
});

test("census: a home pick-up is open (cap) but never waiting for a wing", () => {
  const jobs = {
    h: { jobID: `${escorted.HOME_PREFIX}h`, stationCollection: true, factionID: pirate.factionID, status: "in_transit",
      marketEscort: { kind: "home", pirate: true } },
    l: { jobID: `${escorted.JOB_PREFIX}l`, stationCollection: true, factionID: pirate.factionID, status: "in_transit",
      marketEscort: { kind: "lowsec", pirate: true } },
  };
  const rows = escorted.census({ flights: {} }, jobs);
  assert.deepEqual(rows.get(pirate.factionID), { free: 0, open: 2, waiting: 1 });
  rows.noteReserved(pirate.factionID, true);
  assert.deepEqual(rows.get(pirate.factionID), { free: 0, open: 3, waiting: 1 });
  rows.noteReserved(pirate.factionID);
  assert.deepEqual(rows.get(pirate.factionID), { free: 0, open: 4, waiting: 2 });
});

// ---- reserve: switches -----------------------------------------------------------------------------------------

test("OFF: a pirate buyer is refused exactly as before (no job, no budget row, no census pass, no blocker)", () => {
  for (const settings of [null, { ...PON, pirates: false }]) {
    let asked = 0;
    const f = fixture({ settings, wings: 1, employerOf: () => { asked++; return null; } });
    for (const stationID of [claim2, low]) {
      const notes = {};
      assert.equal(f.collection.reserve({ ...f.input, stationID }, f.living, 1, notes), null);
      // b29 #594: no blocker or escort blocker; only the diagnostic reason (notes.miss) of the silent refusal.
      assert.deepEqual(Object.keys(notes), ["miss"]);
      assert.equal(typeof notes.miss, "string");
    }
    assert.deepEqual(f.state.jobs, {});
    assert.equal(f.state.factionMarkets, undefined, "no budget row");
    assert.equal(f.flight.freightJobID, undefined);
    assert.equal(asked, 0);
  }
});

// ---- reserve: home claim (no escort) -------------------------------------------------------------------------------

test("ON: a home-claim pick-up is reserved WITHOUT any escort wing, under the home kind", () => {
  const f = fixture({ wings: 0 });
  const reserved = f.collection.reserve(f.input, f.living, 1);
  assert.ok(reserved);
  assert.equal(escorted.routeKind(reserved.jobID), "home");
  assert.deepEqual(reserved.escorted, { jumps: 1, lowsecSystems: 0, kind: "home", pirate: true });
  const job = f.state.jobs[reserved.jobID];
  assert.equal(job.marketEscort.kind, "home");
  assert.equal(job.marketEscort.pirate, true);
  assert.equal(job.marketEscort.giveUpMs, 0, "no escort wait");
  assert.equal(job.marketEscort.budget, undefined, "the budget handle is not saved on the job");
  assert.equal(job.marketEscort.budgetDay, 0);
  assert.equal(job.riskBand, "nullsec");
  assert.equal(job.factionID, pirate.factionID);
  assert.equal(job.routeSpec.collectionJobID, reserved.jobID);
  assert.equal(job.returnRouteSpec.collectionJobID, reserved.jobID);
  assert.equal(f.flight.freightJobID, reserved.jobID);
});

test("ON: a pick-up uses only the pirate's own haulers (another pirate faction's or an empire hauler is not taken)", () => {
  const f = fixture();
  f.flight.homeCorporationID = otherPirate.corporationID;
  assert.equal(refused(f, f.input), null);
  f.flight.homeCorporationID = empire.corporationID;
  assert.equal(refused(f, f.input), null);
  assert.deepEqual(f.state.jobs, {});
});

test("ON: the claim asked is the hauler's own corporation's", () => {
  const asked = [];
  const f = fixture({ pirateClaim: (_, corporationID) => { asked.push(corporationID); return CLAIM; } });
  assert.ok(f.collection.reserve({ ...f.input, corporationID: pirate.corporationID }, f.living, 1));
  assert.deepEqual(asked, [pirate.corporationID]);
});

// ---- reserve: low-sec (escort) ------------------------------------------------------------------------------------

test("ON: a low-sec pick-up needs a free same-faction pirate escort wing; police do not count", () => {
  const none = fixture({ wings: 0, police: 2 });
  assert.equal(refused(none, { ...none.input, stationID: low }), "TRADING_ESCORT_NO_WING");
  assert.deepEqual(none.state.jobs, {});
  assert.equal(none.state.factionMarkets?.piratePickupBudgets, undefined, "refused before the day budget is fixed");
  const other = fixture({ wings: 1 });
  other.living.flights.wing0.homeCorporationID = otherPirate.corporationID;
  assert.equal(refused(other, { ...other.input, stationID: low }), "TRADING_ESCORT_NO_WING", "another pirate faction's wing");
  const f = fixture({ wings: 1 });
  const reserved = f.collection.reserve({ ...f.input, stationID: low }, f.living, 1);
  assert.ok(reserved);
  assert.equal(escorted.routeKind(reserved.jobID), "lowsec");
  assert.deepEqual(reserved.escorted, { jumps: 1, lowsecSystems: 1, kind: "lowsec", pirate: true });
  const job = f.state.jobs[reserved.jobID];
  assert.equal(job.marketEscort.kind, "lowsec");
  assert.equal(job.marketEscort.giveUpMs, 30 * MIN);
  assert.equal(job.riskBand, "lowsec");
});

test("ON: other null-sec and any high-sec seller are refused (escortRoute)", () => {
  for (const stationID of [nul, high]) {
    const f = fixture({ wings: 2 });
    assert.equal(refused(f, { ...f.input, stationID }), "TRADING_ESCORT_ROUTE");
    assert.deepEqual(f.state.jobs, {});
    balanced(f);
  }
});

test("ON: the same guards as Card 1 hold for pirates: price + 1%/jump, red seller system", () => {
  const f = fixture();
  assert.equal(refused(f, { ...f.input, priceLimit: 3.02 }), "TRADING_ESCORT_PRICE");
  const { priceLimit, ...noLimit } = f.input;
  void priceLimit;
  assert.equal(refused(f, noLimit), "TRADING_ESCORT_PRICE");
  const red = fixture({ dangerRed: () => true });
  assert.equal(refused(red, red.input), "TRADING_ESCORT_DANGER");
  assert.deepEqual(red.state.jobs, {});
});

test("cap: home pick-ups count toward the per-faction cap together with low-sec ones", () => {
  const f = fixture({ haulers: 3, wings: 2 });
  assert.ok(f.collection.reserve(f.input, f.living, 5), "home");
  assert.ok(f.collection.reserve({ ...f.input, stationID: low }, f.living, 5), "low-sec");
  assert.equal(refused(f, f.input, 5), "TRADING_ESCORT_CAP");
  assert.equal(refused(f, f.input, 6), "TRADING_ESCORT_CAP", "a later pulse counts the open jobs from state");
});

// ---- daily spend cap (coordinator final ruling, design sec. 14) ---------------------------------------------------

test("pirateDailyPercent: default 1, range 0-5, outside -> 1", () => {
  assert.equal(escorted.pirateDailyPercent(undefined), 1);
  assert.equal(escorted.pirateDailyPercent(0), 0);
  assert.equal(escorted.pirateDailyPercent(0.5), 0.5);
  assert.equal(escorted.pirateDailyPercent(5), 5);
  assert.equal(escorted.pirateDailyPercent(5.1), 1);
  assert.equal(escorted.pirateDailyPercent(-1), 1);
  assert.equal(escorted.pirateDailyPercent("x"), 1);
});

test("daily cap: fixed at the first attempt of the world day, counted once with the job, quantity cut to what is left", () => {
  const f = fixture({ haulers: 3, spendableISK: 1_000 });          // 1 % = 10 ISK; price 3
  const first = f.collection.reserve(f.input, f.living, 1_000);
  assert.ok(first);
  assert.equal(first.quantity, 3, "cut from 10 to floor(10 / 3)");
  assert.deepEqual(f.state.factionMarkets.piratePickupBudgets[pirate.factionID], { day: 0, budgetISK: 10, spentISK: 9 });
  assert.equal(f.state.jobs[first.jobID].marketEscort.budgetDay, 0);
  // 1 ISK left: nothing more today, also not with a richer wallet later the same day.
  assert.equal(refused(f, f.input, 2_000), "TRADING_PICKUP_DAILY_CAP");
  assert.equal(refused(f, { ...f.input, spendableISK: 1e9 }, 3_000), "TRADING_PICKUP_DAILY_CAP");
  assert.deepEqual(f.state.factionMarkets.piratePickupBudgets[pirate.factionID], { day: 0, budgetISK: 10, spentISK: 9 },
    "a refused attempt spends nothing and does not reset the day");
  // A new world day: a new row from the cash at that moment.
  const next = f.collection.reserve({ ...f.input, spendableISK: 2_000 }, f.living, DAY + 5);
  assert.ok(next);
  assert.equal(next.quantity, 6);
  assert.deepEqual(f.state.factionMarkets.piratePickupBudgets[pirate.factionID], { day: 1, budgetISK: 20, spentISK: 18 });
});

test("daily cap: one row per pirate faction; a refund does not give the budget back", async () => {
  const f = fixture({ spendableISK: 1_000 });
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "warping";
  f.collection.reconcile(f.living, 3_000);
  delete f.living.flights.hauler0;                                      // killed before the purchase
  f.collection.reconcile(f.living, 4_000);
  f.collection.reconcile(f.living, 5_000);
  assert.equal(row.status, "rejected");
  balanced(f);
  assert.equal(job.status, "lost");
  // b30: the exchange names the refusal once.
  assert.deepEqual(f.logs.filter(line => line.startsWith("[StationExchange] rejected ")),
    [`[StationExchange] rejected trade=${row.tradeID} kind=buy faction=${pirate.factionID} station=${claim2} type=34 ` +
      `quantity=${row.quantity} reason=collection-lost-before-purchase`]);
  assert.equal(f.state.factionMarkets.piratePickupBudgets[pirate.factionID].spentISK, 9, "the refund gives nothing back");
  assert.deepEqual(Object.keys(f.state.factionMarkets.piratePickupBudgets), [String(pirate.factionID)]);
});

test("R8: a pirate with ~0 cash buys nothing (budget 0 -> no job, no escrow)", () => {
  for (const spendableISK of [0, 2, null]) {
    const f = fixture({ spendableISK });
    const input = { ...f.input };
    if (spendableISK === null) delete input.spendableISK;                // a caller that names no cash
    assert.equal(refused(f, input), "TRADING_PICKUP_DAILY_CAP");
    assert.deepEqual(f.state.jobs, {});
    assert.equal(f.flight.freightJobID, undefined);
    balanced(f);
  }
});

test("daily cap 0 %: the runtime treats it as no pirate pick-ups (pirates off), and a 0 budget refuses anyway", () => {
  const f = fixture({ settings: { ...PON, pirateDailyPercent: 0 } });
  assert.equal(refused(f, f.input), "TRADING_PICKUP_DAILY_CAP");
  assert.deepEqual(f.state.jobs, {});
  // The runtime wiring: switch on but 0 % -> escortedRoutes().pirates false, and stage 21 sees pirate buying off.
  const source = require("node:fs").readFileSync(require.resolve("../src/space/npc/ambientTraffic/livingEconomyRuntime"), "utf8");
  assert.match(source, /pirates: gates\.isEnabled\("livingEconomy\.marketPirateHaulers", config\) &&\s+escorted\.pirateDailyPercent\(config\.livingEconomyMarketPiratePickupDailyCashPercent\) > 0/);
  assert.match(source, /marketPirateHaulersEnabled: \(\) => gates\.isEnabled\("livingEconomy\.marketPirateHaulers", config\) &&/);
});

// ---- after reserve: give-up, stall, loss, restart -----------------------------------------------------------------

test("a home pick-up never waits for an escort: no escort give-up; the 30-min stall clock runs and refunds once", async () => {
  const f = fixture();
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);                           // route assigned; hauler still docked at home
  for (let at = 2_000 + MIN; at <= 2_000 + COLLECTION_STALL_MS + 2 * MIN; at += MIN) f.collection.reconcile(f.living, at);
  assert.notEqual(job.collectionError, "COLLECTION_ESCORT_TIMEOUT");
  assert.equal(job.marketEscort.waitMs, 0, "no escort wait is counted");
  assert.equal(job.collectionError, "COLLECTION_STALLED");
  assert.equal(row.status, "rejected");
  balanced(f);
  assert.equal(f.closed.length, 1);
  // b30: the stall names itself once (docked at home, so not homeward).
  const stalled = f.logs.filter(line => line.startsWith("[StationCollection] "));
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].replace(/ no_progress_min=\d+ /, " no_progress_min=N "),
    `[StationCollection] stalled job=${job.jobID} faction=${pirate.factionID} trade=${row.tradeID} kind=escorted ` +
    "flight=hauler0 phase=docked system=10 error=COLLECTION_STALLED no_progress_min=N homeward=n");
  assert.ok(Number(stalled[0].match(/no_progress_min=(\d+)/)[1]) >= 30);
  for (let at = 2_000 + COLLECTION_STALL_MS + 3 * MIN; at <= 2_000 + COLLECTION_STALL_MS + 6 * MIN; at += MIN) f.collection.reconcile(f.living, at);
  balanced(f);
  assert.equal(f.closed.length, 1, "refunded and closed once");
});

test("a killed home hauler starts the seller station's cool-off (shared mark), once", async () => {
  const f = fixture({ haulers: 2 });
  const { job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "warping";
  f.collection.reconcile(f.living, 3_000);
  assert.ok(job.marketEscort.departedAtMs > 0);
  delete f.living.flights.hauler0;
  f.collection.reconcile(f.living, 4_000);
  f.collection.reconcile(f.living, 5_000);
  assert.equal(f.state.factionMarkets.escortLosses[`${pirate.factionID}:${claim2}`], 4_000);
  assert.equal(f.logs.filter(line => line.startsWith("[MarketEscort] hauler-lost")).length, 1);
  balanced(f);
  assert.equal(refused(f, f.input, 4_000 + 23 * H), "TRADING_ESCORT_COOLOFF");
  assert.ok(f.collection.reserve(f.input, f.living, 4_000 + 24 * H), "after the cool-off");
});

test("a low-sec pirate pick-up gives up at its limit with one refund (Card 1's give-up applies)", async () => {
  const f = fixture({ wings: 1, settings: { ...PON, giveUpMs: 10 * MIN } });
  const { row, job } = await reserveAndBuy(f, 1_000, { ...f.input, stationID: low });
  f.collection.reconcile(f.living, 2_000);
  for (let at = 2_000 + MIN; at <= 2_000 + 12 * MIN; at += MIN) f.collection.reconcile(f.living, at);
  assert.equal(job.collectionError, "COLLECTION_ESCORT_TIMEOUT");
  assert.equal(row.status, "rejected");
  balanced(f);
});

test("restart mid-pick-up: the saved home job keeps kind, mark and budget day; delivered and credited once", async () => {
  const f = fixture();
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "warping"; f.flight.currentSystemID = 11;
  f.collection.reconcile(f.living, 3_000);
  f.state.jobs = JSON.parse(JSON.stringify(f.state.jobs));
  f.state.factionMarkets = JSON.parse(JSON.stringify(f.state.factionMarkets));
  const saved = f.state.jobs[job.jobID];
  assert.deepEqual({ kind: saved.marketEscort.kind, pirate: saved.marketEscort.pirate, day: saved.marketEscort.budgetDay },
    { kind: "home", pirate: true, day: 0 });
  assert.equal(f.state.factionMarkets.piratePickupBudgets[pirate.factionID].spentISK, 30);
  const restarted = f.make({ escortedRoutes: () => null });             // switch OFF after restart: the mark still rules
  assert.equal(publicRouteAllowed({ world: f.world, flight: f.flight, route: saved.routeSpec, claimed: CLAIM,
    atWar: () => false }), true);
  f.flight.phase = "docked"; f.flight.stationID = claim2;
  restarted.reconcile(f.living, 4_000);
  await f.exchange.recover();
  assert.equal(row.status, "awaiting_collection");
  restarted.reconcile(f.living, 5_000);
  f.flight.phase = "warping";
  restarted.reconcile(f.living, 6_000);
  f.flight.phase = "docked"; f.flight.stationID = home;
  restarted.reconcile(f.living, 7_000);
  restarted.reconcile(f.living, 8_000);
  assert.deepEqual(f.closed, ["delivered"]);
  assert.equal(f.fills, 1);
  // b29: the pirate home pick-up's end is named once (run8 saw only pickup + departed).
  assert.equal(f.logs.filter(line => /^\[MarketEscort\] delivered .*kind=home pirate=1 .*goods=yes/.test(line)).length, 1);
  assert.equal(f.state.factionMarkets.piratePickupBudgets[pirate.factionID].spentISK, 30, "nothing counted twice");
});

test("b30: a purchase refused at the seller comes home empty and the delivered line names the refusal", async () => {
  const f = fixture({ refusePurchase: "TRADING_PURCHASE_REJECTED" });
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "warping"; f.flight.currentSystemID = 11;
  f.collection.reconcile(f.living, 3_000);
  f.flight.phase = "docked"; f.flight.stationID = claim2;                // arrived at the seller
  f.collection.reconcile(f.living, 4_000);
  await f.exchange.recover();                                           // the buy is refused there
  assert.equal(row.status, "rejected");
  assert.equal(row.reason, "TRADING_PURCHASE_REJECTED");
  f.collection.reconcile(f.living, 5_000);
  f.flight.phase = "warping";
  f.collection.reconcile(f.living, 6_000);
  f.flight.phase = "docked"; f.flight.stationID = home;
  f.collection.reconcile(f.living, 7_000);
  f.collection.reconcile(f.living, 8_000);
  assert.deepEqual(f.closed, ["delivered"]);
  assert.equal(f.fills, 0);
  assert.equal(job.status, "delivered");
  balanced(f);
  const delivered = f.logs.filter(line => line.startsWith("[MarketEscort] delivered "));
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /^\[MarketEscort\] delivered .*kind=home pirate=1 .* goods=no reason=TRADING_PURCHASE_REJECTED( trip_min=\d+)?$/);
  // b30: the exchange named the refusal at the seller, once.
  assert.equal(f.logs.filter(line => /^\[StationExchange\] rejected trade=\S+ kind=buy .*reason=TRADING_PURCHASE_REJECTED$/.test(line)).length, 1);
});

test("b30: a collection that ends without its trade writes one cancelled line; at most 20 a minute, then the dropped count", () => {
  const f = fixture();
  const lost = id => ({ jobID: id, stationCollection: true, stationTradeID: `missing-${id}`, factionID: pirate.factionID,
    status: "in_transit" });
  for (let i = 0; i < 25; i++) f.state.jobs[`gone${i}`] = lost(`gone${i}`);
  f.collection.reconcile(f.living, 1_000);
  assert.equal(f.closed.length, 25, "every job still ends (behaviour unchanged)");
  const ended = () => f.logs.filter(line => line.startsWith("[StationCollection] "));
  assert.equal(ended().length, 20);
  assert.equal(ended()[0], `[StationCollection] cancelled job=gone0 faction=${pirate.factionID} trade=missing-gone0 kind=plain ` +
    "flight=none phase=none system=none error=none cause=trade-missing");
  f.state.jobs.late = lost("late");
  f.collection.reconcile(f.living, 1_000 + 60_000);
  assert.deepEqual(ended().slice(20), ["[StationCollection] ended-suppressed count=5 window_s=60",
    `[StationCollection] cancelled job=late faction=${pirate.factionID} trade=missing-late kind=plain ` +
    "flight=none phase=none system=none error=none cause=trade-missing"]);
});

// ---- runFlight / allowsRoute for a pirate pick-up hauler ----------------------------------------------------------

function territoryFixture({ hosted = true } = {}) {
  const population = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const C1 = 30099101, C2 = 30099102, LOW = 30099103, OUT = 30099104;
  const systems = [{ solarSystemID: C1, regionID: 1, security: -0.4 }, { solarSystemID: C2, regionID: 1, security: -0.5 },
    { solarSystemID: LOW, regionID: 2, security: 0.3 }, { solarSystemID: OUT, regionID: 3, security: -0.2 }];
  const stations = [{ stationID: 60000200, solarSystemID: C1, corporationID: hosted ? pirate.corporationID : 1000045 },
    { stationID: 60000201, solarSystemID: C2, corporationID: 1000045 },
    { stationID: 60000202, solarSystemID: LOW, corporationID: 1000045 },
    { stationID: 60000203, solarSystemID: OUT, corporationID: 1000045 }];
  const links = [[C1, C2], [C1, LOW], [C2, OUT]];
  const world = { getSolarSystems: () => systems, getStations: () => stations, getStationFactionID: () => 0,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })) };
  const policy = { employerRegistryRevision: 1, empireTerritoryRevision: 1, radius: 1, empireBaseBudget: 8, hosting: [] };
  const base = { stationID: 60000200, systemID: C1, operatingSystemIDs: [C1, C2, LOW] };
  const state = { corporateTerritories: { rules: policy, corporations: [{ corporationID: pirate.corporationID,
    factionID: pirate.factionID, pirateFactionKey: "guristas", families: ["hauler"], bases: [base],
    pirateTerritory: { claimedSystemIDs: [C1, C2], huntingSystemIDs: [LOW] } }] } };
  const hauler = id => ({ flightID: "h", family: "hauler", actorIDs: ["c"], homeCorporationID: pirate.corporationID,
    operationalBaseStationID: 60000200, freightJobID: id, currentSystemID: C2 });
  return { population, world, state, hauler, C1, C2, LOW, OUT };
}

test("runFlight: a pirate home pick-up hauler runs through its claim null-sec; allowsRoute judges the kind with the claim", () => {
  const t = territoryFixture();
  const homeID = `${escorted.HOME_PREFIX}t`, lowID = `${escorted.JOB_PREFIX}t`;
  const homeRoute = { collectionJobID: homeID, systemIDs: [t.C1, t.C2], endpointStationIDs: [60000200, 60000201] };
  let ran = 0, held = 0;
  t.population.runFlight(t.state, t.hauler(homeID), homeRoute, t.world, 100, () => ran++, () => held++);
  assert.deepEqual([ran, held], [1, 0]);
  assert.equal(t.population.collectionRouteFlyable(t.state, t.hauler(homeID), homeRoute, t.world), true);
  assert.equal(t.population.allowsRoute(t.state, t.hauler(homeID), homeRoute, t.world), true);
  // Leaving the claim: a home-kind route through other null-sec or into low-sec is refused.
  const outRoute = { collectionJobID: homeID, systemIDs: [t.C1, t.C2, t.OUT], endpointStationIDs: [60000200, 60000203] };
  assert.equal(t.population.collectionRouteFlyable(t.state, t.hauler(homeID), outRoute, t.world), false);
  const lowAsHome = { collectionJobID: homeID, systemIDs: [t.C1, t.LOW], endpointStationIDs: [60000200, 60000202] };
  assert.equal(t.population.collectionRouteFlyable(t.state, t.hauler(homeID), lowAsHome, t.world), false);
  // The same systems under the low-sec kind pass (claim + low-sec).
  const lowRoute = { collectionJobID: lowID, systemIDs: [t.C1, t.LOW], endpointStationIDs: [60000200, 60000202] };
  assert.equal(t.population.collectionRouteFlyable(t.state, t.hauler(lowID), lowRoute, t.world), true);
});

test("reserve-side route check: a pirate base station neither owned nor hosted refuses the pick-up (no money moves)", () => {
  const t = territoryFixture({ hosted: false });
  const homeID = `${escorted.HOME_PREFIX}t`;
  const homeRoute = { collectionJobID: homeID, systemIDs: [t.C1, t.C2], endpointStationIDs: [60000200, 60000201] };
  assert.equal(t.population.collectionRouteFlyable(t.state, t.hauler(homeID), homeRoute, t.world), false);
  // Reserve turns that into routeUnavailable before any escrow.
  const f = fixture({ routeFlyable: () => false });
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  assert.equal(notes.blocker, "TRADING_ROUTE_UNAVAILABLE");
  assert.deepEqual(f.state.jobs, {});
  assert.equal(f.state.factionMarkets.piratePickupBudgets[pirate.factionID].spentISK, 0, "nothing spent");
  balanced(f);
});

test("an unmarked pirate route is unchanged: runFlight applies no territory rule and collectionRouteFlyable says yes", () => {
  const t = territoryFixture({ hosted: false });
  const plain = { collectionJobID: "station-collection:p", systemIDs: [t.C1, t.C2], endpointStationIDs: [60000200, 60000201] };
  assert.equal(t.population.collectionRouteFlyable(t.state, t.hauler("station-collection:p"), plain, t.world), true);
});

// ---- stage 21 ---------------------------------------------------------------------------------------------------

const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
function stageFixture({ pirateOn = true, escortsOn = true, imports = false, bids = [], available = 0, surplusOn = true,
  legacyOn = false, goodOverride = {} } = {}) {
  const state = { jobs: {} }, funds = { factionID: pirate.factionID, cashISK: 1e9, escrowISK: 0 };
  const station = { ...pirate, stationID: 60003760, regionID: 10000015 };
  const good = { typeID: 34, name: "Tritanium", priceAnchor: 10, volume: 0.01, targetQuantity: 10, category: "low_mineral", ...goodOverride };
  const rows = [], calls = [], reserves = [];
  const exchange = { list: () => rows, recover: async () => {},
    sell: async row => { calls.push(["sell", row]); rows.push({ ...row, kind: "sell", status: "open" }); },
    buy: async row => { calls.push(["buy", row]); rows.push({ ...row, kind: "buy", status: "settled" }); },
    cancel: async id => calls.push(["cancel", id]) };
  const pool = { listBalances: () => [{ factionID: pirate.factionID, stationID: station.stationID, typeID: good.typeID, available }],
    available: () => available };
  const access = { active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: state, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: g => g.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: [good], PROCUREMENT_INPUT_GOODS: [good],
      getGood: () => good, isMineralGood: g => ["low_mineral", "high_mineral"].includes(g?.category),
      getFactionIndustryStation: s => ({ ...s, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: error => { throw error; },
    listReplacementRequirements: () => [], procurement: { ensureCorporation: () => funds, listOpenOrders: () => bids },
    stationCollection: { reserve: input => { reserves.push({ ...input });
      return { jobID: `${escorted.HOME_PREFIX}s`, quantity: input.quantity, escorted: { jumps: 1, lowsecSystems: 0, kind: "home", pirate: true } }; } },
    commitFactionSource: () => {}, getOnlineMs: () => 0,
    factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => surplusOn, factionLegacySurplusSalesEnabled: () => legacyOn,
    accountFor: () => funds,
    marketEscortedRoutesEnabled: () => escortsOn, marketPirateHaulersEnabled: () => pirateOn,
    marketLowsecPickupPriceLimit: () => 1.1, marketImportsEnabled: () => imports,
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource }) };
  return { port, calls, reserves, station, state, pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]),
    livingState: { actors: {} }, nowMs: 1 };
}
const OFFERS = [
  { order_id: "same", source: "player", owner_id: 90000001, station_id: 60003760, price: 9, vol_remaining: 5 },
  { order_id: "away", source: "player", owner_id: 90000001, station_id: 60003761, price: 10, vol_remaining: 5 },
];
async function withBooks(sells, body) {
  const original = marketDaemonClient.call;
  const reads = [];
  marketDaemonClient.call = async (_, args) => { reads.push(args.region_id); return { sells: sells.map(row => ({ ...row })) }; };
  try { return await body(reads); } finally { marketDaemonClient.call = original; }
}

test("stage OFF: a pirate shortage reads no book and reserves nothing (b24 behaviour), also with only one switch on", async () => {
  for (const [escortsOn, pirateOn] of [[false, false], [true, false], [false, true]]) {
    const f = stageFixture({ escortsOn, pirateOn });
    await withBooks(OFFERS, async reads => {
      await stage.run(f);
      assert.deepEqual(reads, [], `escorts=${escortsOn} pirates=${pirateOn}`);
    });
    assert.deepEqual(f.reserves, []);
    assert.deepEqual(f.calls.filter(c => c[0] === "buy"), []);
    const skips = f.state.stationTradingBuyingSkips?.[pirate.factionID] || {};
    assert.equal(skips.pirateSameStation, undefined);
    assert.equal(skips.pirateHomeOffers, undefined);
  }
});

test("stage ON: a same-station pirate offer is never bought; the other station goes through reserve with the day-budget cash", async () => {
  const f = stageFixture();
  await withBooks(OFFERS, async reads => {
    await stage.run(f);
    assert.ok(reads.length >= 1 && reads.length <= 3, "home region plus at most two corridor low-sec regions");
    assert.equal(reads[0], 10000015, "the home region first");
  });
  assert.equal(f.reserves.length, 1);
  assert.equal(f.reserves[0].stationID, 60003761);
  assert.ok(f.reserves[0].spendableISK > 0, "reserve gets the spendable cash for the day budget");
  assert.ok(f.reserves[0].priceLimit > 0);
  const buys = f.calls.filter(c => c[0] === "buy");
  assert.equal(buys.length, 1);
  assert.equal(buys[0][1].orderID, "away");
  assert.equal(buys[0][1].spendableISK, undefined, "the exchange row carries no budget field");
  assert.equal(buys[0][1].priceLimit, undefined);
  const skips = f.state.stationTradingBuyingSkips[pirate.factionID];
  assert.ok(skips.pirateSameStation >= 1);
  assert.ok(skips.pirateHomeOffers >= 2, "home-region sell rows counted (R7 note)");
});

test("stage ON: an open pirate buy order for the key covers the need (no fetch of the same shortfall)", async () => {
  const f = stageFixture({ bids: [{ stationID: 60003760, typeID: 34, remainingQuantity: 1e6 }] });
  await withBooks(OFFERS, async reads => {
    await stage.run(f);
    assert.deepEqual(reads, []);
  });
  assert.deepEqual(f.reserves, []);
});

test("stage ON with b25 imports on: a pirate writes no import state and gets no import counters", async () => {
  const f = stageFixture({ imports: true });
  await withBooks(OFFERS, async () => { await stage.run(f); });
  const clocks = f.state.factionMarkets?.importShortages || {};
  assert.deepEqual(Object.keys(clocks).filter(key => key.startsWith(`${pirate.factionID}:`)), []);
  const skips = f.state.stationTradingBuyingSkips[pirate.factionID];
  assert.equal(skips.importShortageYoung, undefined);
  assert.equal(skips.importRoute, undefined);
  assert.equal(f.reserves.length, 1);
  assert.equal(f.reserves[0].marketImport, undefined);
});

// ---- coordinator rule change 16 Nov: with surplus sales OFF a pirate may buy (never list) a non-mineral target ----

const DRONE = { typeID: 2454, name: "Hobgoblin I", volume: 5, category: "drone", priceAnchor: 3000 };
const DRONE_OFFERS = [{ order_id: "d1", source: "player", owner_id: 90000001, station_id: 60003761, price: 3000, vol_remaining: 5 }];

test("rule change, surplus OFF: a pirate buys its non-mineral target through the marked pick-up; switch OFF = b24 skip", async () => {
  for (const pirateOn of [false, true]) {
    const f = stageFixture({ pirateOn, surplusOn: false, legacyOn: true, goodOverride: DRONE });
    await withBooks(DRONE_OFFERS, async reads => {
      await stage.run(f);
      if (!pirateOn) assert.deepEqual(reads, [], "OFF: the b24 unauthorizedSale skip, no book read");
    });
    if (!pirateOn) { assert.deepEqual(f.calls, []); assert.deepEqual(f.reserves, []); continue; }
    assert.equal(f.reserves.length, 1, "every pirate buy goes through reserve (the marked job)");
    assert.deepEqual(f.calls.map(c => c[0]), ["buy"]);
    assert.equal(f.calls[0][1].collection.jobID, `${escorted.HOME_PREFIX}s`);
  }
});

test("rule change, surplus OFF: a pirate with non-mineral surplus lists NOTHING, with pirate pick-ups on or off", async () => {
  for (const pirateOn of [false, true]) {
    const f = stageFixture({ pirateOn, surplusOn: false, legacyOn: true, available: 100, goodOverride: DRONE });
    await withBooks(DRONE_OFFERS, async () => { await stage.run(f); });
    assert.deepEqual(f.calls.filter(c => c[0] === "sell"), [], `pirates=${pirateOn}`);
  }
});

test("surplus ON: a pirate non-mineral shortage is fetched under the same guards (through reserve)", async () => {
  const f = stageFixture({ surplusOn: true, goodOverride: DRONE });
  await withBooks(DRONE_OFFERS, async () => { await stage.run(f); });
  assert.equal(f.reserves.length, 1);
  assert.ok(f.reserves[0].priceLimit > 0);
  assert.deepEqual(f.calls.map(c => c[0]), ["buy"]);
});

test("empire path keeps Card 1's order: no free wing is reported before the route test (review LOW 1)", () => {
  const f = fixture({ wings: 0 });
  f.flight.homeCorporationID = empire.corporationID;
  const input = { ...f.input, corporationID: empire.corporationID, stationID: nul };
  assert.equal(refused(f, input), "TRADING_ESCORT_NO_WING");
  assert.deepEqual(f.state.jobs, {});
  assert.equal(f.state.factionMarkets, undefined, "an empire never touches the pirate budget");
});

test("review LOW 2: the budget is spent at reserve and stays spent if the buy never happens or fails (no money moves)", () => {
  const f = fixture({ spendableISK: 1_000 });
  const reserved = f.collection.reserve(f.input, f.living, 1_000);  // the stage's exchange.buy then throws: no buy
  assert.ok(reserved);
  assert.equal(f.state.factionMarkets.piratePickupBudgets[pirate.factionID].spentISK, 9);
  balanced(f);
  assert.equal(f.fills, 0);
  const g = fixture({ haulers: 2, spendableISK: 1_000 });
  assert.ok(g.collection.reserve(g.input, g.living, 1_000));
  assert.equal(refused(g, g.input, 2_000), "TRADING_PICKUP_DAILY_CAP", "a failed buy gives nothing back the same day");
});

test("review LOW 3 / R8: after a restart the budget row and the jobs' budget day and spend agree", () => {
  const f = fixture({ haulers: 3, spendableISK: 100_000 });            // 1 % = 1,000 ISK
  for (const stationID of [claim2, claim2]) assert.ok(f.collection.reserve({ ...f.input, stationID }, f.living, 1_000));
  const saved = JSON.parse(JSON.stringify({ jobs: f.state.jobs, factionMarkets: f.state.factionMarkets }));
  const row = saved.factionMarkets.piratePickupBudgets[pirate.factionID];
  const jobs = Object.values(saved.jobs).filter(job => job.marketEscort?.pirate);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => job.marketEscort.budgetDay === row.day));
  assert.equal(row.spentISK, jobs.reduce((sum, job) => sum + job.quantity * 3, 0));
  assert.equal(row.budgetISK, 1_000);
});

// b29 tidy (wiring): a refused escorted pick-up reaches the throttled skip line through stage 21's real call site.
test("stage ON wiring: a refused pick-up logs one [MarketEscort] skip line per faction:type:reason per hour and counts the skip", async () => {
  const logger = require("../src/utils/logger");
  const lines = [], realInfo = logger.info;
  logger.info = line => { lines.push(String(line)); };
  escorted._resetSkipLinesForTest();
  try {
    const f = stageFixture();
    f.port.stationCollection = { reserve: (input, _living, _now, notes) => {
      notes.escortBlocker = "TRADING_ESCORT_NO_WING"; notes.escortDetail = { free: 0, waiting: 2 }; return null; } };
    await withBooks(OFFERS, async () => { await stage.run(f); await stage.run({ ...f, nowMs: f.nowMs + 1 }); });
    const skipLines = lines.filter(line => line.startsWith("[MarketEscort] skip "));
    assert.equal(skipLines.length, 1, `exactly one line for the same key in the hour (${skipLines.join(" | ")})`);
    assert.match(skipLines[0], new RegExp(`faction=${pirate.factionID} station=60003760 type=34 reason=escortNoWing source_station=60003761 ask=10 free=0 waiting=2`));
    assert.ok(f.state.stationTradingBuyingSkips[pirate.factionID].escortNoWing >= 1, "the skip counter moves too");
  } finally { logger.info = realInfo; escorted._resetSkipLinesForTest(); }
});
