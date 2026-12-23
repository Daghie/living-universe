"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { buildReplacementNeeds, demandKind } = require("../src/_secondary/replacementNeedsProjection");
const remainingItems = require("../src/space/npc/ambientTraffic/livingDeploymentCondition").remainingItems;
const employer = { corporationID: 1, corporationName: "Amarr fleet", factionID: 500003 };
const catalog = { getGood: id => ({ name: Number(id) === 100 ? "Kestrel" : "Scourge Light Missile" }) };
const actor = (id, extra = {}) => ({ actorID: id, ...employer, shipTypeID: 100, homeStationID: 10,
  awaitingStockShipTypeID: 100, stockDrawn: false, stockGeneration: 1, losses: 1, ...extra });
const demand = (id, actorID, extra = {}) => ({ demandID: id, actorID, ...employer, status: "pending",
  shipTypeID: 100, shipName: "Military Cargo label", encounterID: `loss:${id}`, stationID: 10, createdAtMs: 100,
  requirements: [{ typeID: 100, quantity: 1 }, { typeID: 201, quantity: 329,
    supply: { blockingReason: "PRODUCTION_INPUT_STOCK_EXHAUSTED", supplyStatus: "blocked_inputs",
      inputRequirements: [{ typeID: 34, typeName: "Tritanium", missingQuantity: 50 }] } }], ...extra });
const issued = (id, generation = 1, extra = {}) => ({ actorID: id, ...employer, token: `${id}:${generation}:fit`,
  status: "issued", shipTypeID: 100, createdAtMs: 200, items: [{ typeID: 100, quantity: 1 }, { typeID: 201, quantity: 329 }], ...extra });
const build = extra => buildReplacementNeeds({ catalog, getEmployer: id => id === 1 ? employer : null,
  resolveFit: () => ({ items: [{ typeID: 100, quantity: 1 }, { typeID: 201, quantity: 329 }] }),
  remainingItems, nowMs: 1000, ...extra });

test("actual pilots, not unit totals or demand status, separate destruction/rearm/first issue/history", () => {
  const actors = [actor("lost"), actor("staged"), actor("first", { losses: 0, stockGeneration: 0 }),
    actor("survivor", { stockDrawn: true, awaitingStockShipTypeID: 0, stockReservationID: "survivor:1:fit", shipEquipment: { modules: [], charges: [] } }),
    actor("boarded", { stockDrawn: true, stockReservationID: "boarded:1:fit" })];
  const demands = [demand("lost", "lost"), demand("staged", "staged", { status: "fulfilled", stockCreditedAtMs: 150,
    fulfilledQuantities: { 100: 1, 201: 329 } }), demand("rearm", "survivor", { encounterID: "rearm:survivor:capture" }),
    demand("old", "boarded", { requiredStockGeneration: 1 }), demand("cancelled", "boarded", { status: "cancelled" })];
  const work = {};
  const index = buildReplacementNeeds({ actors, demands, custody: [issued("survivor"), issued("boarded")], catalog,
    getEmployer: () => employer, resolveFit: () => ({ items: [{ typeID: 100, quantity: 1 }] }), remainingItems, nowMs: 1000 }, work);
  const selected = index.select(500003, 1, 1);
  assert.equal(selected.waitingDestroyed, 2); assert.equal(selected.survivorRearm, 1); assert.equal(selected.firstIssue, 1);
  assert.equal(selected.destroyedRows.length, 1, "counts precede the row cap");
  assert.equal(selected.destroyedRows[0].shipName, "Kestrel");
  assert.equal(selected.destroyedRows[0].requirements[1].quantity, 329, "329 ammunition units are not 329 ships");
  assert.equal(selected.destroyedRows[0].requirements[1].blockingReason, "PRODUCTION_INPUT_STOCK_EXHAUSTED");
  assert.equal(selected.rearmRows[0].requirements.length, 1);
  assert.equal(selected.rearmRows[0].requirements[0].typeID, 201, "a survivor does not need another hull");
  assert.equal(index.byDemandID.get("old").pilotIssued, true, "a stale pending demand is history after a matching issue");
  assert.equal(index.byDemandID.get("cancelled").pilotIssued, false);
  assert.equal(index.select(500003, 1, 50).destroyedRows.find(row => row.actorID === "staged").blockers[0], "AWAITING_PILOT_ISSUE");
  assert.equal(selected.history, 2);
  assert.equal(work.replacementActorsRead, actors.length); assert.equal(work.replacementDemandsRead, demands.length);
  const before = { ...work };
  for (let poll = 0; poll < 100; poll++) index.select(500003, 1, 1);
  assert.deepEqual(work, before, "selection never rereads population, custody or demands");
});

test("issued evidence must match actor/hull, postdate the loss and use the required generation", () => {
  for (const issue of [issued("other"), issued("pilot", 0), issued("pilot", 1, { createdAtMs: 90 }),
    issued("pilot", 1, { shipTypeID: 200 }), issued("pilot", 1, { status: "reserved" }), issued("pilot", 1, { items: [] })]) {
    const result = build({ actors: [actor("pilot", { stockDrawn: true, stockReservationID: issue.token })],
      demands: [demand("D", "pilot", { status: "fulfilled", requiredStockGeneration: 1 })], custody: [issue] });
    assert.equal(result.byDemandID.get("D").pilotIssued, false);
  }
});

test("offline/unavailable differs from a known empty live roster, and legacy rearm stays typed", () => {
  const unavailable = build({ demands: [demand("D", "absent")] }).select(500003, 1);
  assert.equal(unavailable.state, "unavailable"); assert.equal(unavailable.waitingDestroyed, null);
  assert.equal(unavailable.firstIssue, null); assert.equal(unavailable.historyRows.length, 1);
  const empty = build({ actors: [] }).select(500003, 1);
  assert.equal(empty.state, "available"); assert.equal(empty.waitingDestroyed, 0);
  assert.equal(demandKind({ encounterID: "rearm:a:capture" }), "rearm");
  assert.equal(demandKind({ replacementKind: "destroyed", encounterID: "rearm:a:capture" }), "destroyed");
});

test("local stock goes to the oldest waiting pilot first, and only a missing hull counts as one", () => {
  // Inserted youngest first, so the old insertion-order walk handed the shelf to "young".
  const actors = [actor("young"), actor("mid"), actor("old")];
  const demands = [demand("young", "young", { createdAtMs: 500 }), demand("mid", "mid", { createdAtMs: 300 }),
    demand("old", "old", { createdAtMs: 100 })];
  const balances = [{ factionID: 500003, stationID: 10, typeID: 100, available: 2 },
    { factionID: 500003, stationID: 10, typeID: 201, available: 329 }];
  const selected = build({ actors, demands, balances }).select(500003, 1);
  assert.deepEqual(selected.destroyedRows.map(row => row.actorID), ["old", "mid", "young"]);
  const missing = row => Object.fromEntries(row.requirements.map(item => [item.typeID, item.missingQuantity]));
  assert.deepEqual(missing(selected.destroyedRows[0]), { 100: 0, 201: 0 }, "the oldest pilot's package is on the shelf");
  assert.deepEqual(missing(selected.destroyedRows[1]), { 100: 0, 201: 329 }, "hull in stock, ammunition short");
  assert.deepEqual(missing(selected.destroyedRows[2]), { 100: 1, 201: 329 });
  assert.equal(selected.waitingDestroyed, 3);
  assert.equal(selected.destroyedMissingHull, 1, "a pilot short only ammunition is not short a hull");
  assert.equal(build({ demands }).select(500003, 1).destroyedMissingHull, null, "unknown while offline");
});

test("#321: waiting rows carry the saved recovery deadline, ship-fetch clock and home station name", () => {
  const actors = [
    actor("recovering", { capsuleerRecovery: { phase: "home", lostAtMs: 700, readyAtMs: 300_700, blocker: null,
      nextWakeAtMs: 300_700 } }),
    actor("boarding", { awaitingStockSinceMs: 900, capsuleerRecovery: { phase: "boarding", lostAtMs: 100, readyAtMs: 300_100,
      blocker: "CAPSULEER_WAITING_FOR_FINITE_FIT" }, fetchBlocked: "NO_SURPLUS_FIT_IN_FACTION" }),
    actor("freight-lost", { awaitingStockSinceMs: 900, fetchFreightLostAtMs: 950 }),
    actor("fetching", { fetch: { phase: "outbound" }, awaitingStockSinceMs: 900 }),
    actor("survivor", { stockDrawn: true, awaitingStockShipTypeID: 0, stockReservationID: "survivor:1:fit",
      awaitingStockSinceMs: 900, shipEquipment: { modules: [], charges: [] } })];
  const selected = build({ actors, custody: [issued("survivor")], shipFetchWaitMs: 2_700_000,
    stationName: id => id === 10 ? "H-PA29 V - Moon 1 - Guristas Assembly Plant" : null }).select(500003, 1);
  const row = id => selected.destroyedRows.find(entry => entry.actorID === id);
  assert.deepEqual(row("recovering").recovery, { phase: "home", lostAtMs: 700, readyAtMs: 300_700, blocker: null });
  assert.equal(row("recovering").shipFetch, null, "no fetch clock before the pilot reaches boarding");
  assert.equal(row("recovering").stationName, "H-PA29 V - Moon 1 - Guristas Assembly Plant");
  assert.deepEqual(row("boarding").shipFetch, { inProgress: false, phase: null, waitingSinceMs: 900,
    eligibleAtMs: 900 + 2_700_000, blocked: "NO_SURPLUS_FIT_IN_FACTION" }, "the saved wait clock, not the row's age");
  assert.equal(row("freight-lost").shipFetch.eligibleAtMs, 950, "lost fetch freight makes the next fetch eligible at once");
  assert.equal(row("freight-lost").recovery, null);
  assert.equal(row("fetching").shipFetch.inProgress, true);
  assert.equal(selected.rearmRows[0].shipFetch, null, "a survivor rearm has no ship-fetch clock");
});

test("a survivor rearm row carries its flight's docked state and how long it has been out", () => {
  const survivor = (id, flightID) => actor(id, { flightID, stockDrawn: true, awaitingStockShipTypeID: 0,
    stockReservationID: `${id}:1:fit`, shipEquipment: { modules: [], charges: [] } });
  const flights = { held: { flightID: "held", phase: "mission_holding", missionJourney: { kind: "security_standby", startedAtMs: 400 } },
    home: { flightID: "home", phase: "station_dwell", missionJourney: null } };
  const selected = build({ actors: [survivor("patrol", "held"), survivor("docked", "home"), survivor("lost", "gone")],
    custody: [issued("patrol"), issued("docked"), issued("lost")], flightOf: pilot => flights[pilot.flightID] || null }).select(500003, 1);
  const row = id => selected.rearmRows.find(entry => entry.actorID === id);
  assert.deepEqual(row("patrol").rearmWait, { flightID: "held", phase: "mission_holding", docked: false, outSinceMs: 400 });
  assert.deepEqual(row("docked").rearmWait, { flightID: "home", phase: "station_dwell", docked: true, outSinceMs: 0 });
  assert.equal(row("lost").rearmWait, null, "no flight, no claim about docking");
  assert.equal(build({ actors: [survivor("plain", "held")], custody: [issued("plain")] }).select(500003, 1).rearmRows[0].rearmWait, null,
    "a caller without flights gets no flight state");
});

test("each loss in history keeps its own boarding time, not the pilot's latest", () => {
  const HOUR = 3_600_000;
  const pilot = actor("twice", { stockDrawn: true, stockReservationID: "twice:3:fit", awaitingStockShipTypeID: 0 });
  const demands = [demand("first", "twice", { status: "fulfilled", createdAtMs: 10 * HOUR, encounterID: "loss:a" }),
    demand("second", "twice", { status: "fulfilled", createdAtMs: 18 * HOUR, encounterID: "loss:b" }),
    demand("third", "twice", { status: "fulfilled", createdAtMs: 30 * HOUR, encounterID: "loss:c" })];
  const custody = [issued("twice", 1, { status: "lost", createdAtMs: 10 * HOUR + 300_000 }),
    issued("twice", 3, { createdAtMs: 30 * HOUR + 300_000 })];
  const index = build({ actors: [pilot], demands, custody });
  const row = id => index.byDemandID.get(id);
  assert.equal(row("first").pilotIssuedAtMs, 10 * HOUR + 300_000, "boarded 5 minutes after its own loss");
  assert.equal(row("third").pilotIssuedAtMs, 30 * HOUR + 300_000);
  assert.equal(row("second").pilotIssued, true, "a later loss proves it boarded in between");
  assert.equal(row("second").pilotIssuedAtMs, 0, "its custody row is folded away, so no time is invented");
});

test("a request closed by the pilot boarding is history boarded at that time, not a cancellation", () => {
  const MIN = 60_000;
  const pilot = actor("reboarded", { stockDrawn: true, stockReservationID: "reboarded:2:fit", awaitingStockShipTypeID: 0 });
  const demands = [demand("handout", "reboarded", { status: "cancelled", createdAtMs: 100 * MIN, encounterID: "loss:h",
      pilotIssuedToken: "reboarded:2:fit", pilotIssuedAtMs: 105 * MIN, cancelledAtMs: 105 * MIN,
      closedByHandout: { token: "reboarded:2:fit", atMs: 105 * MIN } }),
    demand("withdrawn", "reboarded", { status: "cancelled", createdAtMs: 50 * MIN, encounterID: "loss:w" }),
    demand("earlier", "reboarded", { status: "fulfilled", createdAtMs: 10 * MIN, encounterID: "loss:e" })];
  const index = build({ actors: [pilot], demands, custody: [] });
  const row = id => index.byDemandID.get(id);
  assert.equal(row("handout").stage, "issued");
  assert.equal(row("handout").pilotIssued, true);
  assert.equal(row("handout").pilotIssuedAtMs, 105 * MIN, "boarded 5 minutes after the loss");
  assert.equal(row("withdrawn").stage, "cancelled", "a real cancellation stays one");
  assert.equal(row("withdrawn").pilotIssued, false);
  assert.equal(row("withdrawn").pilotIssuedAtMs, 0);
  assert.equal(row("earlier").pilotIssued, true, "the handout-closed loss is a later loss: it boarded in between");
  assert.equal(row("earlier").pilotIssuedAtMs, 0, "with no custody row, no time is invented");
});

test("LU JOB M4b: the join pauses at least every 200 rows of each per-row loop, and the paused build equals the plain one", () => {
  const { buildReplacementNeedsSteps, PAUSE_EVERY_ROWS } = require("../src/_secondary/replacementNeedsProjection");
  assert.equal(typeof buildReplacementNeedsSteps, "function", "the join exists as steps");
  const N = 1000;
  const actors = Array.from({ length: N }, (_value, i) => actor("p" + String(i).padStart(4, "0"), i % 3 === 0 ? { losses: 0, stockGeneration: 0 } : {}));
  const demands = actors.filter((_actor, i) => i % 2 === 0).map((row, i) => demand("d" + i, row.actorID, { createdAtMs: 100 + i }));
  let lookups = 0;
  const input = () => ({ actors, demands, custody: [], catalog, getEmployer: () => { lookups += 1; return employer; },
    resolveFit: () => ({ items: [{ typeID: 100, quantity: 1 }, { typeID: 201, quantity: 329 }] }), remainingItems, nowMs: 1000 });
  const shown = index => JSON.parse(JSON.stringify({ history: index.history, corporations: index.corporations,
    faction: index.select(500003, 0, 500), corporation: index.select(500003, 1, 500), summary: index.summary(500003) }));
  const plain = shown(buildReplacementNeeds(input()));
  const names = [];
  let largestTurn = 0;
  lookups = 0;
  const steps = buildReplacementNeedsSteps(input());
  let step = steps.next();
  while (!step.done) {
    names.push(step.value);
    largestTurn = Math.max(largestTurn, lookups);
    lookups = 0;
    step = steps.next();
  }
  largestTurn = Math.max(largestTurn, lookups);
  // One employer lookup per demand (history), per pilot (waiting) and per pilot again (groups): 2,500 rows in this fixture.
  assert.ok(largestTurn <= PAUSE_EVERY_ROWS, `largest turn read ${largestTurn} rows (limit ${PAUSE_EVERY_ROWS}; it was all 2,500 in one piece)`);
  for (const expected of ["replacement-needs:custody", "replacement-needs:history", "replacement-needs:waiting", "replacement-needs:needs", "replacement-needs:groups"]) {
    assert.ok(names.includes(expected), `pause point ${expected} in ${[...new Set(names)].join(",")}`);
  }
  assert.ok(names.length >= Math.floor((demands.length + 2 * N) / PAUSE_EVERY_ROWS), `${names.length} pauses`);
  assert.equal(plain.faction.waitingDestroyed + plain.faction.firstIssue, N, "the fixture's pilots all wait for a hull");
  assert.deepEqual(shown(step.value), plain);
});

test("101 IND-W2: a first or handed-back hull is not shown as a destroyed-ship replacement", () => {
  const actors = [
    actor("skipped", { losses: 0, stockGeneration: 2 }),
    actor("handedback", { losses: 1, stockGeneration: 2 }),
    actor("lost", { losses: 1, stockGeneration: 2 }),
  ];
  const custody = [issued("handedback", 1, { status: "returned", createdAtMs: 300 }),
    issued("lost", 0, { status: "returned", createdAtMs: 100 }), issued("lost", 1, { status: "lost", createdAtMs: 300 })];
  const shown = build({ actors, custody }).select(500003, 1, 10);
  assert.deepEqual(shown.destroyedRows.map(row => row.actorID), ["lost"]);
  assert.deepEqual(shown.firstIssueRows.map(row => row.actorID).sort(), ["handedback", "skipped"]);
});

test("101 IND-W2: the supply's own wait kind counts losses, not stock generations", () => {
  const supply = require("../src/space/npc/ambientTraffic/livingDeploymentSupply").createDeploymentSupply({
    getLedger: () => null, markActorDirty: () => {} });
  assert.equal(supply.awaitingKind({ stockGeneration: 3 }), "firstHull");
  assert.equal(supply.awaitingKind({ stockGeneration: 3, losses: 1 }), "replacement");
});
