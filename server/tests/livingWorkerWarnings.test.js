"use strict";

// LU worker warning signs (LU Industry Pilot Logic I1 + I4): lock, landing, local, Orca call, salvager.
// The module is a factory over explicit ports, so every case runs without a world.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createWorkerWarnings, ALERT_MS, SALVAGE_RECHECK_MS } = require(path.join(
  __dirname, "../src/_secondary/livingWorkerWarnings",
));

const NOW = 1_800_000_000_000;
const HIGH = 30000142, LOW = 30002659, OTHER = 30002660;
const FACTION = 500011, OTHER_FACTION = 500012;

// A world of flights per system, a table of hostile players, and recorders for every port.
function rig({ flights = [], hostile = new Set(), members = new Set(), lawful = new Set([HIGH]), supports = new Set(),
  onGrid = () => true } = {}) {
  const bySystem = new Map();
  const byID = new Map();
  for (const flight of flights) {
    byID.set(flight.flightID, flight);
    if (!bySystem.has(flight.currentSystemID)) bySystem.set(flight.currentSystemID, []);
    bySystem.get(flight.currentSystemID).push(flight);
  }
  const events = new Map();
  const log = { escapes: [], prepares: [], unprepares: [], lines: [], listCalls: [], listFlightsVisited: 0 };
  const clock = { now: NOW };
  const w = createWorkerWarnings({
    on: (name, fn) => { events.set(name, fn); return () => events.delete(name); },
    onAttack: fn => { events.set("attack", fn); return () => events.delete("attack"); },
    onFlightArrived: fn => { events.set("arrived", fn); return () => events.delete("arrived"); },
    onFlightMaterialized: fn => { events.set("materialized", fn); return () => events.delete("materialized"); },
    flightByID: id => byID.get(id) || null,
    listFlights: systemID => { log.listCalls.push(systemID); const list = bySystem.get(systemID) || []; log.listFlightsVisited += list.length; return list; },
    leadHull: flight => ({ itemID: flight.leadEntityID, position: { x: 0, y: 0, z: 0 } }),
    isLawful: systemID => lawful.has(systemID),
    factionOf: flight => flight.homeFactionID,
    isHostile: (characterID, factionID) => hostile.has(`${characterID}:${factionID}`),
    isMember: (ship, factionID) => members.has(`${ship.itemID}:${factionID}`),
    onGrid: (ship, hull) => onGrid(ship, hull),
    supportShipID: flight => (supports.has(flight.flightID) ? 777 : 0),
    escape: (flight, request, nowMs) => { log.escapes.push({ flightID: flight.flightID, ...request, nowMs }); return true; },
    prepare: (flight, request, nowMs) => { log.prepares.push({ flightID: flight.flightID, ...request, nowMs }); return true; },
    unprepare: flight => { log.unprepares.push(flight.flightID); return true; },
    log: fields => log.lines.push(fields),
    simNow: () => clock.now, wallNow: () => clock.now,
  });
  w.attach();
  return { w, log, events, clock, emit: (name, ...args) => {
    const at = args.find(a => typeof a === "number" && a > 1e12);
    if (at) clock.now = at;
    return events.get(name)?.(...args);
  } };
}

let flightCounter = 0;
function flight({ systemID = LOW, role = "hauler", family = "hauler", factionID = FACTION, id } = {}) {
  flightCounter += 1;
  return { flightID: id || `living_flight_${flightCounter}`, family, role, currentSystemID: systemID, homeFactionID: factionID,
    materialized: true, phase: "duty_live", leadEntityID: 5000 + flightCounter };
}
const hull = f => ({ itemID: f.leadEntityID, livingUniverseFlightID: f.flightID, npcRole: f.role, systemID: f.currentSystemID });
const player = (characterID, itemID = characterID + 1_000_000) => ({ itemID, session: { characterID }, position: { x: 1, y: 1, z: 1 } });

// ---- LOCK -----------------------------------------------------------------------------------------------

test("lock: low/null hauler leaves at once, one flight visited", () => {
  const target = flight({ systemID: LOW });
  const r = rig({ flights: [target] });
  r.emit("npcTargeted", hull(target), player(42), NOW);
  assert.equal(r.log.escapes.length, 1);
  assert.deepEqual([r.log.escapes[0].flightID, r.log.escapes[0].cause, r.log.escapes[0].srcID],
    [target.flightID, "lock", 42 + 1_000_000]);
  assert.equal(r.log.prepares.length, 0);
  assert.equal(r.log.lines[0].reason, "lock");
  assert.equal(r.log.lines[0].to, "alerted");
  assert.deepEqual(r.log.lines[0].extra, { src: 42 });
  assert.equal(r.log.lines[0].flightID, target.flightID);
  assert.equal(r.log.lines[0].entityID, target.leadEntityID);
  assert.equal(r.w.counters.flightVisits, 1);
});

test("lock: highsec miner PREPARES (alerted), does not escape", () => {
  const target = flight({ systemID: HIGH, role: "miner", family: "miner" });
  const r = rig({ flights: [target] });
  r.emit("npcTargeted", hull(target), player(42), NOW);
  assert.equal(r.log.prepares.length, 1);
  assert.equal(r.log.prepares[0].cause, "lock");
  assert.equal(r.log.escapes.length, 0);
  assert.equal(r.log.lines[0].to, "alerted");
  assert.equal(r.log.lines[0].reason, "lock");
});

test("lock: shuttle and courier leave at once everywhere, highsec included", () => {
  for (const role of ["shuttle", "courier"]) {
    const target = flight({ systemID: HIGH, role, family: role });
    const r = rig({ flights: [target] });
    r.emit("npcTargeted", hull(target), player(7), NOW);
    assert.equal(r.log.escapes.length, 1, role);
    assert.equal(r.log.prepares.length, 0, role);
  }
});

// Live E5 on ddc60ea6 (1 Nov 2026): a hauler flight mixes hauler and market_operator hulls; a lock on the market
// operator gave no warning at all.
test("lock: the market-operator or manufacturer hull of a low-sec hauler flight leaves at once like a hauler", () => {
  for (const role of ["market_operator", "manufacturer"]) {
    const target = flight({ systemID: LOW, role, family: "hauler" });
    const r = rig({ flights: [target] });
    r.emit("npcTargeted", hull(target), player(42), NOW);
    assert.equal(r.log.escapes.length, 1, role);
    assert.equal(r.log.escapes[0].cause, "lock", role);
    assert.equal(r.log.lines[0].to, "alerted", role);
  }
});

test("lock: a repeat inside the 60 s episode does nothing and logs nothing", () => {
  const target = flight({ systemID: LOW });
  const r = rig({ flights: [target] });
  r.emit("npcTargeted", hull(target), player(42), NOW);
  r.emit("npcTargeted", hull(target), player(43), NOW + 10_000);
  assert.equal(r.log.escapes.length, 1);
  assert.equal(r.log.lines.length, 1);
  assert.equal(r.w.counters.repeats, 1);
});

test("lock: a non-LU target allocates nothing and visits nothing", () => {
  const r = rig({ flights: [flight()] });
  const before = r.w.sizes();
  for (const target of [null, {}, { itemID: 1 }, { itemID: 2, npcRole: "hauler" }, { itemID: 3, livingUniverseFlightID: "x", npcRole: "police" }]) {
    r.emit("npcTargeted", target, player(1), NOW);
  }
  assert.deepEqual(r.w.sizes(), before);
  assert.equal(r.w.counters.flightVisits, 0);
  assert.equal(r.log.escapes.length + r.log.prepares.length, 0);
  assert.equal(r.w.counters.ignored, 5);
});

test("lock: a hull of a flight that is not on a grid is ignored", () => {
  const target = flight({ systemID: LOW });
  target.materialized = false;
  const r = rig({ flights: [target] });
  r.emit("npcTargeted", hull(target), player(1), NOW);
  assert.equal(r.log.escapes.length, 0);
});

test("lock released: a flight that only prepared carries on; the next lock prepares again", () => {
  const target = flight({ systemID: HIGH, role: "miner", family: "miner" });
  const r = rig({ flights: [target] });
  const locker = player(42);
  r.emit("npcTargeted", hull(target), locker, NOW);
  r.emit("npcUntargeted", hull(target), locker, NOW + 5_000);
  assert.deepEqual(r.log.unprepares, [target.flightID]);
  r.emit("npcTargeted", hull(target), locker, NOW + 6_000);
  assert.equal(r.log.prepares.length, 2);
});

test("lock released only when the LAST locker lets go", () => {
  const target = flight({ systemID: HIGH, role: "miner", family: "miner" });
  const r = rig({ flights: [target] });
  const a = player(1), b = player(2);
  r.emit("npcTargeted", hull(target), a, NOW);
  r.emit("npcTargeted", hull(target), b, NOW + 1);
  r.emit("npcUntargeted", hull(target), a, NOW + 2);
  assert.equal(r.log.unprepares.length, 0);
  r.emit("npcUntargeted", hull(target), b, NOW + 3);
  assert.equal(r.log.unprepares.length, 1);
});

// ---- LANDING --------------------------------------------------------------------------------------------

test("landing: a stranger landing on the grid in low/null sends the workers away", () => {
  const a = flight({ role: "miner", family: "miner" }), b = flight({ role: "hauler" });
  const r = rig({ flights: [a, b] });
  r.emit("playerLandedOnGrid", player(9), LOW, NOW);
  assert.deepEqual(r.log.escapes.map(e => e.flightID).sort(), [a.flightID, b.flightID].sort());
  assert.ok(r.log.escapes.every(e => e.cause === "landing"));
  assert.ok(r.log.lines.every(line => line.reason === "landing" && line.extra.src === 9));
});

test("landing: a member of the worker's faction (militia) causes no reaction", () => {
  const a = flight({ role: "miner", family: "miner" });
  const ship = player(9);
  const r = rig({ flights: [a], members: new Set([`${ship.itemID}:${FACTION}`]) });
  r.emit("playerLandedOnGrid", ship, LOW, NOW);
  assert.equal(r.log.escapes.length, 0);
  assert.equal(r.log.lines.length, 0);
});

test("landing: workers on another grid of the system do not react", () => {
  const a = flight({ role: "miner", family: "miner" });
  const r = rig({ flights: [a], onGrid: () => false });
  r.emit("playerLandedOnGrid", player(9), LOW, NOW);
  assert.equal(r.log.escapes.length, 0);
});

test("landing: highsec is ignored (low/null only)", () => {
  const a = flight({ systemID: HIGH, role: "miner", family: "miner" });
  const r = rig({ flights: [a] });
  r.emit("playerLandedOnGrid", player(9), HIGH, NOW);
  assert.equal(r.log.escapes.length, 0);
  assert.equal(r.log.listCalls.length, 0);
});

test("landing: only the landing system's flights are visited", () => {
  const flights = [];
  for (let i = 0; i < 1500; i += 1) flights.push(flight({ systemID: 30010000 + (i % 200), role: "miner", family: "miner" }));
  const r = rig({ flights, lawful: new Set() });
  r.emit("playerLandedOnGrid", player(9), 30010003, NOW);
  assert.deepEqual(r.log.listCalls, [30010003]);
  assert.ok(r.w.counters.flightVisits <= 8, `visited ${r.w.counters.flightVisits}`);
});

// ---- LOCAL ----------------------------------------------------------------------------------------------

test("local: a hostile entering low/null sends only that faction's miners away", () => {
  const mine = flight({ role: "miner", family: "miner", factionID: FACTION });
  const other = flight({ role: "miner", family: "miner", factionID: OTHER_FACTION });
  const haul = flight({ role: "hauler", factionID: FACTION });
  const r = rig({ flights: [mine, other, haul], hostile: new Set([`42:${FACTION}`]) });
  r.emit("playerEnteredSystem", player(42), LOW, null, NOW);
  assert.deepEqual(r.log.escapes.map(e => e.flightID), [mine.flightID]);
  assert.equal(r.log.escapes[0].cause, "local");
  assert.equal(r.log.lines[0].reason, "local");
  assert.deepEqual(r.log.lines[0].extra, { src: 42 });
  assert.deepEqual([...r.w.hostilesInLocal(LOW).get(FACTION)], [42]);
});

test("local: a player who is not hostile changes nothing", () => {
  const mine = flight({ role: "miner", family: "miner" });
  const r = rig({ flights: [mine] });
  r.emit("playerEnteredSystem", player(5), LOW, null, NOW);
  assert.equal(r.log.escapes.length, 0);
  assert.equal(r.w.hostilesInLocal(LOW).size, 0);
});

test("local: highsec keeps no local fact and no reaction", () => {
  const mine = flight({ systemID: HIGH, role: "miner", family: "miner" });
  const r = rig({ flights: [mine], hostile: new Set([`42:${FACTION}`]) });
  r.emit("playerEnteredSystem", player(42), HIGH, null, NOW);
  assert.equal(r.log.escapes.length, 0);
  assert.equal(r.w.hostilesInLocal(HIGH), null);
});

test("local: hostility that starts while the player is in local (attack feed) sends the miners away", () => {
  const mine = flight({ role: "miner", family: "miner" });
  const hostile = new Set();
  const r = rig({ flights: [mine], hostile });
  r.emit("playerEnteredSystem", player(42), LOW, null, NOW);
  assert.equal(r.log.escapes.length, 0);
  hostile.add(`42:${FACTION}`);
  r.emit("attack", { factionID: FACTION, systemID: LOW, attackerCharacterID: 42, source: "player", atMs: NOW + 1000 });
  assert.equal(r.log.escapes.length, 1);
  assert.equal(r.log.escapes[0].cause, "local");
});

test("local: an NPC or virtual attack does not make a player hostile", () => {
  const mine = flight({ role: "miner", family: "miner" });
  const r = rig({ flights: [mine], hostile: new Set([`42:${FACTION}`]) });
  r.emit("playerEnteredSystem", player(42), LOW, null, NOW);
  const before = r.log.escapes.length;
  r.emit("attack", { factionID: FACTION, systemID: LOW, attackerFlightID: "x", source: "npc", atMs: NOW });
  r.emit("attack", { factionID: FACTION, systemID: LOW, source: "virtual", atMs: NOW });
  assert.equal(r.log.escapes.length, before);
});

test("local: a miner flight that arrives while the hostile sits in local is warned (no flapping back in)", () => {
  const hostile = new Set([`42:${FACTION}`]);
  const r = rig({ flights: [], hostile });
  r.emit("playerEnteredSystem", player(42), LOW, null, NOW);
  assert.equal(r.log.escapes.length, 0);
  const late = flight({ role: "miner", family: "miner" });
  r.emit("arrived", { flight: late, systemID: LOW, at: NOW + 1000, reason: "test" });
  assert.equal(r.log.escapes.length, 1);
  assert.equal(r.log.escapes[0].flightID, late.flightID);
  // the 60 s episode: arriving again inside it does nothing
  r.emit("arrived", { flight: late, systemID: LOW, at: NOW + 2000, reason: "test" });
  assert.equal(r.log.escapes.length, 1);
});

// SPEC-local-sign-on-materialize-20261103: a wing that materializes in place (mission journey restore) arrives nowhere.
test("local U1: a miner flight that MATERIALIZES while a hostile sits in local is warned once, src = his ship", () => {
  const hostile = new Set([`42:${FACTION}`]);
  const r = rig({ flights: [], hostile });
  r.emit("playerEnteredSystem", player(42), LOW, null, NOW);
  assert.equal(r.log.escapes.length, 0, "no miners in space yet");
  assert.ok(r.events.has("materialized"), "attach subscribes the onFlightMaterialized port");
  const late = flight({ role: "miner", family: "miner" });
  r.emit("materialized", { flight: late, systemID: LOW });
  assert.equal(r.log.escapes.length, 1);
  assert.deepEqual([r.log.escapes[0].flightID, r.log.escapes[0].cause, r.log.escapes[0].srcID], [late.flightID, "local", 42 + 1_000_000]);
  assert.deepEqual(r.log.lines.map(line => [line.flightID, line.to, line.reason]), [[late.flightID, "alerted", "local"]]);
});

test("local U2: the same flight hears the materialize AND the arrival in the same second -> still one warning", () => {
  const hostile = new Set([`42:${FACTION}`]);
  const r = rig({ flights: [], hostile });
  r.emit("playerEnteredSystem", player(42), LOW, null, NOW);
  const late = flight({ role: "miner", family: "miner" });
  r.emit("materialized", { flight: late, systemID: LOW });
  r.emit("arrived", { flight: late, systemID: LOW, at: NOW, reason: "test" });
  assert.equal(r.log.escapes.length, 1);
  assert.equal(r.log.lines.filter(line => line.reason === "local").length, 1);
});

test("local: after the hostility window ended a newly arrived miner is not warned", () => {
  const hostile = new Set([`42:${FACTION}`]);
  const r = rig({ flights: [], hostile });
  r.emit("playerEnteredSystem", player(42), LOW, null, NOW);
  hostile.clear();   // the 15-minute window ran out
  const late = flight({ role: "miner", family: "miner" });
  r.emit("arrived", { flight: late, systemID: LOW, at: NOW + 1000, reason: "test" });
  assert.equal(r.log.escapes.length, 0);
  assert.equal(r.w.hostilesInLocal(LOW).size, 0);
});

test("local: only the entered system's flights are visited (1,500 flights / 200 systems)", () => {
  const flights = [];
  for (let i = 0; i < 1500; i += 1) {
    flights.push(flight({ systemID: 30010000 + (i % 200), role: "miner", family: "miner", factionID: Math.floor(i / 200) % 2 ? FACTION : OTHER_FACTION }));
  }
  const r = rig({ flights, lawful: new Set(), hostile: new Set([`42:${FACTION}`]) });
  r.emit("playerEnteredSystem", player(42), 30010007, null, NOW);
  assert.ok(r.log.listCalls.every(id => id === 30010007), r.log.listCalls.join());
  assert.ok(r.log.listFlightsVisited <= 16, `list reads ${r.log.listFlightsVisited}`);
  // only the angry faction's miners of that one system were warned
  assert.ok(r.log.escapes.length >= 1 && r.log.escapes.length <= 4, `escapes ${r.log.escapes.length}`);
  assert.ok(r.log.escapes.every(e => flights.find(f => f.flightID === e.flightID).currentSystemID === 30010007 &&
    flights.find(f => f.flightID === e.flightID).homeFactionID === FACTION));
});

test("local: 1,000 enter/leave cycles leave hostilesInLocal empty", () => {
  const r = rig({ flights: [flight({ role: "miner", family: "miner" })], hostile: new Set([`42:${FACTION}`]) });
  for (let i = 0; i < 1000; i += 1) {
    const ship = player(1000 + (i % 7));
    r.emit("playerEnteredSystem", ship, LOW, null, NOW + i * 100_000);
    r.emit("playerLeftSystem", ship, LOW, NOW + i * 100_000 + 1);
  }
  assert.equal(r.w.sizes().local, 0);
  assert.equal(r.w.hostilesInLocal(LOW), null);
});

test("local: the hostile leaves -> the fact drops its entry; another player keeps it", () => {
  const r = rig({ flights: [flight({ role: "miner", family: "miner" })], hostile: new Set([`42:${FACTION}`]) });
  const bad = player(42), other = player(8);
  r.emit("playerEnteredSystem", bad, LOW, null, NOW);
  r.emit("playerEnteredSystem", other, LOW, null, NOW + 1);
  r.emit("playerLeftSystem", bad, LOW, NOW + 2);
  assert.equal(r.w.hostilesInLocal(LOW).size, 0);
  assert.equal(r.w.sizes().local, 1);
  r.emit("playerLeftSystem", other, LOW, NOW + 3);
  assert.equal(r.w.sizes().local, 0);
});

// ---- Orca / Porpoise (I4) ---------------------------------------------------------------------------------

test("orca: any warning in a mining flight with a support ship asks the WHOLE flight with cause orcaCall", () => {
  const fleet = flight({ role: "miner", family: "miner" });
  const r = rig({ flights: [fleet], supports: new Set([fleet.flightID]) });
  r.emit("npcTargeted", hull(fleet), player(42), NOW);
  assert.equal(r.log.escapes.length, 1);
  assert.equal(r.log.escapes[0].cause, "orcaCall");
  assert.equal(r.log.escapes[0].flightID, fleet.flightID);
  // lock on the Orca hull itself reaches the same flight
  const fleet2 = flight({ role: "mining_support", family: "miner" });
  const r2 = rig({ flights: [fleet2], supports: new Set([fleet2.flightID]) });
  r2.emit("npcTargeted", hull(fleet2), player(42), NOW);
  assert.equal(r2.log.escapes.length, 1);
  assert.equal(r2.log.escapes[0].cause, "orcaCall");
});

test("orca: a miner flight without a support ship keeps the plain cause", () => {
  const fleet = flight({ role: "miner", family: "miner" });
  const r = rig({ flights: [fleet] });
  r.emit("npcTargeted", hull(fleet), player(42), NOW);
  assert.equal(r.log.escapes[0].cause, "lock");
});

// ---- salvager (I4) -----------------------------------------------------------------------------------------

test("salvage: a site with a fight, or a hostile player on its grid, is deferred; a clear site is claimed", () => {
  let fight = true, hostileHere = false;
  const w = createWorkerWarnings({
    activeFight: () => fight, hostileOnGrid: () => hostileHere, simNow: () => NOW,
  });
  const site = { siteID: "LES-1" }, destination = { systemID: LOW, position: { x: 0, y: 0, z: 0 } };
  assert.equal(w.salvageGate({ site, destination, factionID: FACTION, nowMs: NOW }).why, "fight");
  fight = false; hostileHere = true;
  // inside the recheck window the answer is remembered (no second read)
  const checksBefore = w.counters.salvageChecks;
  assert.equal(w.salvageGate({ site, destination, factionID: FACTION, nowMs: NOW + 1000 }).cached, true);
  assert.equal(w.counters.salvageChecks, checksBefore);
  // at its own deadline it rechecks
  assert.equal(w.salvageGate({ site, destination, factionID: FACTION, nowMs: NOW + SALVAGE_RECHECK_MS }).why, "hostile");
  hostileHere = false;
  assert.equal(w.salvageGate({ site, destination, factionID: FACTION, nowMs: NOW + 2 * SALVAGE_RECHECK_MS }), null);
  assert.equal(w.sizes().deferred, 0);
});

test("salvage: 48 jobs and 1 hot site -> only that site is checked against its grid", () => {
  let reads = 0;
  const w = createWorkerWarnings({ activeFight: () => false, hostileOnGrid: (systemID) => { reads += 1; return systemID === 99; }, simNow: () => NOW });
  let deferred = 0;
  for (let i = 0; i < 48; i += 1) {
    const hot = i === 5;
    if (w.salvageGate({ site: { siteID: `s${i}` }, destination: { systemID: hot ? 99 : 1, position: {} }, factionID: 1, nowMs: NOW })) deferred += 1;
  }
  assert.equal(deferred, 1);
  // one site-read each at claim time (48), never a second one for the hot site while it waits
  assert.equal(reads, 48);
  for (let i = 0; i < 10; i += 1) w.salvageGate({ site: { siteID: "s5" }, destination: { systemID: 99, position: {} }, factionID: 1, nowMs: NOW + 1000 });
  assert.equal(reads, 48);
});

// ---- bookkeeping ---------------------------------------------------------------------------------------------

test("shutdown detaches every listener and empties every map", () => {
  const target = flight({ systemID: LOW });
  const r = rig({ flights: [target] });
  r.emit("npcTargeted", hull(target), player(1), NOW);
  assert.ok(r.w.sizes().alerted > 0);
  r.w.shutdown();
  assert.equal(r.events.size, 0);
  assert.deepEqual(r.w.sizes(), { alerted: 0, lockers: 0, local: 0, deferred: 0 });
});

test("alerted episode ends after 60 s: a new lock acts again", () => {
  const target = flight({ systemID: LOW });
  const r = rig({ flights: [target] });
  r.emit("npcTargeted", hull(target), player(1), NOW);
  r.emit("npcTargeted", hull(target), player(1), NOW + ALERT_MS + 1);
  assert.equal(r.log.escapes.length, 2);
});

test("salvage: a salvager flight that is warned logs alerted and salvageAbort", () => {
  const diver = flight({ role: "salvager", family: "salvage" });
  const r = rig({ flights: [diver] });
  r.emit("playerLandedOnGrid", player(9), LOW, NOW);
  assert.deepEqual(r.log.lines.map(line => line.reason), ["landing", "salvageAbort"]);
  assert.equal(r.log.escapes.length, 1);
});
