"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// Resize at restart, grow half (owner Q3, 19 Nov 2026; internal-docs/reviewers/perf-scale/DESIGN-resize-at-restart-20261119.md
// section 2.4, test row 6). A saved world started at a larger size:
//   - mints by need per faction and role, so the pilot ceiling trims every faction/role a little instead of starving the
//     ones the plan emits last;
//   - gives the police/convoy wings it mints their logistics pilot, as genesis does;
//   - grants new stock to every genuinely new pilot (the grant count compares all pilots with all pilots);
//   - never reuses a used or retired number.
// The REAL 5,000-pilot lore plan grown to 10,000, in memory only (no world or market database).
const T1 = 1_700_000_000_000;
const FROM = 5000;
const TO = 10000;
const numberOf = id => Number(/(\d+)$/.exec(String(id))[1]);

let built = null;
function setup() {
  if (built) return built;
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
  });
  const passes = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses")
    .createPopulationPasses({ resolveProfileID: () => 1 });
  const genesisJSON = JSON.stringify(api.plan.buildPopulationPlan(FROM, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 }));
  const genesis = () => JSON.parse(genesisJSON);
  built = { api, passes, genesis };
  return built;
}

// Pilots per faction/role-block cell (the census blocks), the target's own pilots only (scouts and logistics pilots sit
// beyond the target).
const { ROLE_TO_BLOCK } = require("../src/space/npc/ambientTraffic/livingPopulationCensus");
function cells(state, passes) {
  const counts = new Map();
  for (const flight of Object.values(state.flights || {})) {
    if (flight.pirateRole === "scout") continue;
    for (const actorID of flight.actorIDs) {
      const actor = state.actors[actorID];
      if (!actor || passes.isWingLogisticsPilot(state, actor)) continue;
      const key = `${Number(flight.homeFactionID) || Number(actor.factionID) || 0}|${ROLE_TO_BLOCK[actor.role] || flight.family}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return counts;
}
// Fill of each cell against the target plan. Cells under 40 planned pilots are left out: there one held flight of 4 is
// already 10 %.
function fills(state, plan, passes) {
  const have = cells(state, passes);
  const want = cells(plan, passes);
  const rows = [];
  for (const [key, planned] of want) {
    if (planned < 40) continue;
    rows.push({ key, planned, have: have.get(key) || 0, fill: (have.get(key) || 0) / planned });
  }
  return rows.sort((left, right) => left.fill - right.fill);
}

let grown = null;
function grow() {
  if (grown) return grown;
  const { api, genesis, passes } = setup();
  const saved = genesis();
  // A retired pilot and flight numbered far past the world: no new pilot may get either number.
  saved.retiredActorIDs = ["living_actor_9500"];
  saved.retiredFlightIDs = ["living_flight_7000"];
  const up = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(saved)), TO, T1 + 1000);
  const plan = api.plan.buildPopulationPlan(TO, T1, { loreFleetRevision: saved.loreFleetRevision, wingLogistics: false,
    scoutRevision: saved.scoutRevision, soloPilotPercent: saved.soloPilotPercent,
    shuttleHaulersVersion: saved.shuttleHaulersVersion, territoryPolicy: saved.corporateTerritories?.rules });
  grown = { saved, up, plan, passes, api };
  return grown;
}

test("G1: a grow mints by need: every faction/role cell ends close to the overall fill, none starved", { skip, timeout: 600000 }, (t) => {
  const { up, plan, passes } = grow();
  const rows = fills(up.state, plan, passes);
  const planned = rows.reduce((sum, row) => sum + row.planned, 0);
  const overall = rows.reduce((sum, row) => sum + Math.min(row.have, row.planned), 0) / planned;
  t.diagnostic(`cells=${rows.length} overall=${overall.toFixed(3)} lowest=` +
    rows.slice(0, 5).map(row => `${row.key}:${row.have}/${row.planned}`).join(","));
  assert.ok(rows.length > 20, "fixture: the 10,000 plan has many faction/role cells");
  for (const row of rows) {
    assert.ok(row.fill >= overall - 0.1, `${row.key} ${row.have}/${row.planned} is starved (overall ${overall.toFixed(3)})`);
  }
  assert.ok(Object.keys(up.state.actors).length - passes.wingLogisticsAllowance(up.state, TO) <= TO,
    "the target's own pilots stay inside the new ceiling");
  assert.equal(up.mintOrder, "need");
});

test("G2: with 10 % of the saved flights drifted (kept, their twins wait for room) the grow still fills every cell evenly", { skip, timeout: 600000 }, (t) => {
  const { api, genesis, passes } = setup();
  const { plan } = grow();
  const saved = genesis();
  const flights = Object.values(saved.flights).filter(flight => flight.pirateRole !== "scout");
  let drifted = 0;
  for (let index = 0; index < flights.length; index += 10) {
    flights[index].routeID = `${flights[index].routeID}_drift_resize`;
    drifted += 1;
  }
  const up = api.plan.reconcilePopulationPlan(saved, TO, T1 + 1000);
  const rows = fills(up.state, plan, passes);
  const planned = rows.reduce((sum, row) => sum + row.planned, 0);
  const overall = rows.reduce((sum, row) => sum + Math.min(row.have, row.planned), 0) / planned;
  t.diagnostic(`drifted=${drifted} overall=${overall.toFixed(3)} lowest=` +
    rows.slice(0, 5).map(row => `${row.key}:${row.have}/${row.planned}`).join(","));
  for (const row of rows) {
    assert.ok(row.fill >= overall - 0.1, `${row.key} ${row.have}/${row.planned} is starved (overall ${overall.toFixed(3)})`);
  }
});

test("G3: the police/convoy wings a grow mints carry their logistics pilot, as at genesis", { skip, timeout: 600000 }, () => {
  const { saved, up, passes } = grow();
  const grownLogi = Object.values(up.state.actors).filter(actor => actor.wingLogisticsGrown === true);
  assert.ok(grownLogi.length > 0, "the grow adds logistics pilots");
  assert.equal(up.grownLogisticsPilots, grownLogi.length);
  const perFlight = new Map();
  for (const actor of grownLogi) {
    assert.equal(saved.flights[actor.flightID], undefined, `${actor.actorID} sits in a newly minted wing`);
    assert.ok(passes.isWingLogisticsPilot(up.state, actor), `${actor.actorID} counts as a logistics pilot`);
    assert.ok(up.state.flights[actor.flightID].actorIDs.includes(actor.actorID));
    perFlight.set(actor.flightID, (perFlight.get(actor.flightID) || 0) + 1);
  }
  assert.ok([...perFlight.values()].every(count => count === 1), "one logistics pilot per wing");
  // Every eligible new wing got one: running the same pass again over the minted wings adds nothing.
  const minted = Object.values(up.state.flights).filter(flight => !saved.flights[flight.flightID]);
  const copy = JSON.parse(JSON.stringify(up.state));
  const again = passes.applyGrownWingLogistics(copy, minted.map(flight => copy.flights[flight.flightID]), () => "living_actor_x");
  assert.deepEqual(again, []);
  // The saved genesis range is untouched; the allowance counts the genesis and the grown logistics pilots and scouts.
  assert.equal(up.state.wingLogisticsBase, saved.wingLogisticsBase);
  assert.equal(up.state.wingLogisticsTop, saved.wingLogisticsTop);
  const newScoutPilots = Object.values(up.state.flights).filter(flight => flight.pirateRole === "scout" &&
    !saved.flights[flight.flightID]).reduce((sum, flight) => sum + flight.actorIDs.length, 0);
  assert.equal(passes.wingLogisticsAllowance(up.state, TO),
    passes.wingLogisticsAllowance(saved, FROM) + grownLogi.length + newScoutPilots);
});

test("G4: new pilots and flights are numbered past every used and retired number; no ID is reused", { skip, timeout: 600000 }, () => {
  const { saved, up } = grow();
  const savedActorTop = Math.max(9500, ...Object.keys(saved.actors).map(numberOf));
  const savedFlightTop = Math.max(7000, ...Object.keys(saved.flights).map(numberOf));
  const newActors = Object.keys(up.state.actors).filter(id => !saved.actors[id]);
  const newFlights = Object.keys(up.state.flights).filter(id => !saved.flights[id]);
  assert.ok(newActors.length > 0 && newFlights.length > 0);
  assert.ok(newActors.every(id => numberOf(id) > savedActorTop), "actor numbers");
  assert.ok(newFlights.every(id => numberOf(id) > savedFlightTop), "flight numbers");
  assert.equal(new Set(newActors.map(numberOf)).size, newActors.length, "no number twice");
  for (const id of Object.keys(saved.actors)) assert.ok(up.state.actors[id], `saved pilot ${id} kept`);
});

test("G5: every genuinely new pilot of a grow gets a stock grant, the new logistics pilots included", { skip, timeout: 600000 }, () => {
  const { saved, up } = grow();
  const newActors = Object.values(up.state.actors).filter(actor => !saved.actors[actor.actorID]);
  const savedCount = Object.keys(saved.actors).length;
  assert.equal(Object.keys(up.state.actors).length - savedCount, newActors.length);
  assert.equal(newActors.filter(actor => actor.stockGrantEligible === true).length, newActors.length,
    "all new pilots are new beneficiaries (no retirement replacement here)");
  assert.equal(up.state.stockGrantCapacityHighWater, Object.keys(up.state.actors).length);
});

test("G6: the start after a grow keeps every grown wing, mints nothing new and counts the grown logistics pilots", { skip, timeout: 600000 }, () => {
  const { up, api, passes } = grow();
  const next = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(up.state)), TO, T1 + 2000);
  assert.equal(next.mintOrder, "plan", "a start at the same size is not a grow");
  assert.equal(next.grownLogisticsPilots, 0);
  assert.equal(next.mintedFlights, 0);
  assert.deepEqual(Object.keys(next.state.actors).sort(), Object.keys(up.state.actors).sort());
  const grownWingIDs = new Set(Object.values(up.state.actors).filter(actor => actor.wingLogisticsGrown === true)
    .map(actor => actor.flightID));
  assert.deepEqual(next.state.populationMigration.grandfatheredFlightIDs.filter(id => grownWingIDs.has(id)), [],
    "a grown wing matches its planned twin (the logistics pilot is beyond the plan)");
  assert.ok(Object.keys(next.state.actors).length <= TO + passes.wingLogisticsAllowance(next.state, TO),
    "the startup exact gate's ceiling holds");
});

test("G7: a start at the same size keeps plan order and adds no logistics pilot", { skip, timeout: 600000 }, () => {
  const { api, genesis } = setup();
  const result = api.plan.reconcilePopulationPlan(genesis(), FROM, T1 + 1000);
  assert.equal(result.mintOrder, "plan");
  assert.equal(result.grownLogisticsPilots, 0);
  assert.equal(Object.values(result.state.actors).filter(actor => actor.wingLogisticsGrown).length, 0);
});

test("G8: the Monitor's resize summary records the grow", { skip, timeout: 600000 }, () => {
  const { saved, up } = grow();
  const resize = up.state.populationMigration.resize;
  assert.equal(resize.kind, "grow");
  assert.equal(resize.fromSize, saved.populationSize);
  assert.equal(resize.toSize, TO);
  assert.equal(resize.added, Object.keys(up.state.actors).length - Object.keys(saved.actors).length,
    "every new pilot, the new wings' logistics pilots included");
});

test("G9: a grow reaches its target within one flight per faction/role block (deficit-only minting, Reviewer 5)", { skip, timeout: 600000 }, (t) => {
  const { up, plan, passes, saved } = grow();
  const have = cells(up.state, passes);
  const want = cells(plan, passes);
  // Kept drift (saved flights no planned flight matched) stays at a grow (owner 3 Oct); it may sit above its block's plan.
  const drift = cells({ ...up.state, flights: Object.fromEntries((up.state.populationMigration.grandfatheredFlightIDs || [])
    .map(id => [id, up.state.flights[id]])) }, passes);
  const short = [];
  const over = [];
  for (const [key, planned] of want) {
    const count = have.get(key) || 0;
    if (count < planned - 4) short.push(`${key} ${count}/${planned}`);
    if (count > planned + (drift.get(key) || 0)) over.push(`${key} ${count}/${planned}+${drift.get(key) || 0}`);
  }
  t.diagnostic(`blocks ${want.size}; block-held ${(up.blockHeldFlightKeys || []).length}; pending ${up.pendingFlightKeys.length}`);
  assert.deepEqual(short, [], "every block within one flight of its plan");
  assert.deepEqual(over, [], "no block above its plan except by its own kept drift");
  void saved;
});

test("G10: a never-resized world keeps the old same-size minting (no block-held list, a drifted twin still mints into room)", { skip, timeout: 600000 }, () => {
  const { api, genesis } = setup();
  const saved = genesis();
  // Same size, never resized: one police wing drifts (kept with its pilots), another flight is gone (room).
  const police = Object.values(saved.flights).filter(flight => flight.family === "police" && flight.actorIDs.length === 3 &&
    !flight.pirateRole);
  const wing = police[0];
  const other = police.find(flight => flight.routeID !== wing.routeID && flight.operationalBaseStationID !== wing.operationalBaseStationID);
  wing.routeID = other.routeID;
  const gone = Object.values(saved.flights).find(flight => flight.family === "hauler" && flight.actorIDs.length >= 3);
  for (const actorID of gone.actorIDs) delete saved.actors[actorID];
  delete saved.flights[gone.flightID];
  const result = api.plan.reconcilePopulationPlan(saved, FROM, T1 + 1000);
  assert.equal(result.mintOrder, "plan");
  assert.deepEqual(result.blockHeldFlightKeys, [], "no deficit-only rule at a same-size start of a never-resized world");
  assert.ok(result.mintedFlights >= 1, "room is filled as before");
  assert.ok(result.state.populationMigration.grandfatheredFlightIDs.includes(wing.flightID), "drift kept (3 Oct)");
});
