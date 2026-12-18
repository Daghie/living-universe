"use strict";
// b20 help-call-near (SPEC-help-call-near-wings-20261104, OWNER ANSWER 04 Nov 2026): a wave sends only NEAR wings (route <= 5 jumps,
// ETA <= 15 min at real speed incl. the start delay; a wing busy > 10 min stays), and the next wave goes only after every live wing
// of the call has FAILED (left, dead, attacker escaped it, lost / sent home on the way, or down 25 % since it landed); never while
// a sent wing is still travelling or fighting. Rows H1-H7, the cost row P1, the Monitor fields (state, failReason, etaAtMs) and
// the cap control C1. Part 1 runs the real protection factory + engine adapter; part 2 the manager against plain fakes.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createCallEngine } = require("../src/_secondary/livingCombatPilots/callEngine");
const { createCallManager } = require("../src/_secondary/livingCombatPilots/callManager");
const { createGuardIndex } = require("../src/_secondary/livingCombatPilots/guardIndex");

const GUARD_CORP = 1000127, CLIENT_CORP = 1000141, PLAYER = 990001, MIN = 60_000;
const factionOf = id => owners.getEmployer(id)?.factionID ?? 600000 + id;
const CLS = { frig: { rank: 0, effective: 0 } };
// A line of systems 1 - 2 - ... - 12, all inside the guards' area; the attack is in system 1.
const LINE = id => [id - 1, id + 1].filter(n => n >= 1 && n <= 12);
const AREA = Array.from({ length: 12 }, (_, i) => i + 1);

// ── part 1: the real reserve() behind the engine's near filter ──────────────────────────────────────────────────────────
// wing: { system, jumps (the route pathTo returns), power, next (nextTransitionAtMs offset from now; null = unreadable) }
function engineFixture(wings, { transitMs = 18_000, crossingMs = 25_000, clock = true } = {}) {
  const f = { clock: 5_000_000, lines: [], paths: [] };
  const territory = corp => ({ corporationID: corp, pirateTerritory: { claimedSystemIDs: AREA },
    bases: [{ stationID: corp * 10, systemID: 1, operatingSystemIDs: AREA }] });
  const state = { flights: {}, corporateTerritories: { corporations: [territory(GUARD_CORP), territory(CLIENT_CORP)] } };
  const journeys = {
    pathTo: (a, b, fl) => {
      f.paths.push(fl ? fl.flightID : null);
      return a === b ? [a] : Array.from({ length: (fl?.jumps ?? Math.abs(a - b)) + 1 }, (_, i) => i ? b : a);
    },
    assign(id, spec) {
      const fl = state.flights[id];
      if (fl.missionJourney) return { success: false };
      fl.missionJourney = { ...spec, status: "outbound" };
      return { success: true };
    },
    divert: () => ({ success: true }), returnHome: () => ({ success: true }),
  };
  function add(id, family, role, corp, system, extra = {}) {
    return (state.flights[id] = { flightID: id, family, routeID: `route-${id}`, currentSystemID: system,
      homeCorporationID: corp, homeFactionID: factionOf(corp), operationalBaseStationID: corp * 10, actorIDs: [id],
      actors: [{ role, corporationID: corp, factionID: factionOf(corp), homeStationID: corp * 10 }],
      phase: family === "police" ? "virtual_transit" : "physical_transit", ...extra });
  }
  const d = { state: () => state, actors: fl => fl.actors, mark() {}, power: fl => fl.force,
    hullClass: fl => fl.hullClass || null, available: () => true, system: () => ({ security: -0.3, factionID: 1 }), journeys,
    freightRisk: () => null, hasFreightWork: fl => Boolean(fl.freightJobID), routeSystems: () => AREA,
    destination: fl => ({ systemID: fl.currentSystemID, anchorID: 1777 }), attackersPresent: (s, ids) => ids,
    engageAttackers() {}, meets: () => [], callOwnerIDs: () => [] };
  const p = createProtection(d);
  for (const [id, w] of Object.entries(wings)) {
    add(id, "police", "police", GUARD_CORP, w.system, { force: w.power ?? 0.5, hullClass: CLS.frig, jumps: w.jumps,
      nextTransitionAtMs: w.next === null ? undefined : f.clock + (w.next ?? 30_000), ...(w.phase ? { phase: w.phase } : {}), ...(w.routeID ? { routeID: w.routeID } : {}) });
  }
  add("victim", "hauler", "hauler", CLIENT_CORP, 1, { freightJobID: "cargo" });
  const index = createGuardIndex();
  index.bind(state.flights);
  const engine = createCallEngine({ state: d.state, journeys, protection: p, combat: { attackersPresent: () => [], clear() {}, engageAttackers() {} },
    itemType: () => ({ mass: 4e6 }), hullClass: () => CLS.frig, highestClass: list => list.filter(Boolean)[0] || null,
    live: () => [], scene: () => null, entity: () => null, guardsOf: id => index.forFaction(id), fleetOf: () => 0,
    flightsInSystem: () => [], neighbors: LINE, staticAnchors: () => [], now: () => f.clock, log: { info: line => f.lines.push(line) },
    sessions: { findSessionByCharacterID: () => null }, securityBands: { isLawfulSpace: () => false },
    weaponsTimer: { weaponsTimerUntil: () => 0 }, ...(clock ? { transitMs: () => transitMs, crossingMs: () => crossingMs } : {}) });
  Object.assign(f, { p, state, d, index, engine, manager: engine.manager, add });
  f.shoot = () => {
    engine.ops.anchorNear = () => 1777;
    return f.manager.report({ factionID: factionOf(CLIENT_CORP), victimFlightID: "victim", victimRole: "hauler",
      attackerCharacterID: PLAYER, attackerShipTypeID: 587, systemID: 1, attackerEntityID: 5001 });
  };
  f.picked = () => [...(f.manager.list()[0]?.wings.keys() || [])].sort();
  f.count = re => f.lines.filter(l => re.test(l)).length;
  return f;
}

test("H1 RED-FIRST: a wing > 5 jumps away is never picked (neither outside the 5-jump ring nor on a longer route)", () => {
  const f = engineFixture({ near: { system: 3, jumps: 2 }, detour: { system: 4, jumps: 8 }, far: { system: 10, jumps: 9 } });
  f.shoot();
  assert.deepEqual(f.picked(), ["near"], "only the near wing; the detour (8 jumps by its route) and the far one stay");
});

test("H1b RED-FIRST: a near wing whose start is > 10 min away (or unreadable) is not reserved", () => {
  const f = engineFixture({ near: { system: 3, jumps: 2 }, busy: { system: 2, jumps: 1, next: 11 * MIN }, unread: { system: 2, jumps: 1, next: null } });
  f.shoot();
  assert.deepEqual(f.picked(), ["near"]);
});

test("#329 item 2 RED-FIRST: a docked IDLE guard is startable now, however far its own next transition is (or unreadable)", () => {
  const f = engineFixture({ far: { system: 2, jumps: 1, next: 40 * MIN, phase: "docked" }, unread: { system: 3, jumps: 2, next: null, phase: "docked" },
    flying: { system: 2, jumps: 1, next: 40 * MIN } });
  f.shoot();
  assert.deepEqual(f.picked(), ["far", "unread"], "docked idle wings answer; a flying wing with a far transition is still busy");
});

test("#329 item 2 control: a docked wing that holds a journey keeps the old busy rule; the ETA cap still applies", () => {
  const f = engineFixture({ journey: { system: 2, jumps: 1, next: 40 * MIN, phase: "docked" }, slow: { system: 6, jumps: 5, next: 40 * MIN, phase: "docked" } },
    { transitMs: 120_000, crossingMs: 60_000 });
  f.state.flights.journey.missionJourney = { ownerID: "other:1", status: "outbound", dueAtMs: f.clock + 40 * MIN };
  f.shoot();
  assert.deepEqual(f.picked(), [], "a wing already on a journey due in 40 min is busy; a docked wing 5 jumps away misses the 15 min ETA");
});

test("#329 A-R1 (f329 shape): a worker attacked at its production home picks THE home-guard wing in wave 0; without it, no-near-wing", () => {
  const { GUARD_FAMILIES } = require("../src/_secondary/livingCombatPilots/guardIndex");
  // Every other police wing is 6+ jumps off (the Sansha patrols were 12-14 away); the home-guard wing patrols its covering route.
  const far = { far1: { system: 8, jumps: 7 }, far2: { system: 10, jumps: 9 } };
  const without = engineFixture(far);
  without.shoot();
  assert.deepEqual(without.picked(), [], "RED today: no wing in reach");
  assert.equal(without.count(/no-near-wing/), 1);
  const f = engineFixture({ ...far, homeGuard: { system: 3, jumps: 2, routeID: "lowsec_patrol_60014326_home_30001840" } });
  f.shoot();
  assert.deepEqual(f.picked(), ["homeGuard"], "the home-guard wing is the one picked");
  const wing = f.state.flights.homeGuard;
  assert.ok(GUARD_FAMILIES.has(wing.family) && /_home_\d+$/.test(wing.routeID));
  assert.equal(f.count(/no-near-wing/), 0);
});

test("H1 ETA: at real speed a wing whose journey clock + start delay is > 15 min is not picked", () => {
  // 4 jumps: 4 x 120 + 5 x 60 = 780 s + 30 s start = 13.5 min (near); 5 jumps: 600 + 360 = 960 s + 30 s = 16.5 min (far)
  const f = engineFixture({ w4: { system: 5, jumps: 4 }, w5: { system: 6, jumps: 5 } }, { transitMs: 120_000, crossingMs: 60_000 });
  f.shoot();
  assert.deepEqual(f.picked(), ["w4"]);
});

test("Monitor read: each call wing keeps etaAtMs (pick ETA incl. start delay) and state=travelling", () => {
  const f = engineFixture({ near: { system: 3, jumps: 2, next: 40_000 } });
  const at = f.clock;
  f.shoot();
  const wing = f.manager.list()[0].wings.get("near");
  assert.equal(wing.etaAtMs, at + 2 * 18_000 + 3 * 25_000 + 40_000);
  assert.equal(wing.state, "travelling");
  assert.equal(wing.failReason, null);
});

test("PARITY: ETA clock not handed in == LUR getTransitMs / getCrossingMs (same clamps, same helper; default and live config)", () => {
  const { applyClamp } = require("../src/space/npc/ambientTraffic/livingModuleHost");
  const lu = require("../src/space/npc/ambientTraffic/livingModuleClamps").livingUniverse;
  const config = require("../src/config");
  // LUR: getTransitMs() = applyClamp(livingUniverse.virtualTransitSeconds, config) * 1000, getCrossingMs() likewise (getDurationMs)
  const lur = cfg => ({ transit: applyClamp(lu.virtualTransitSeconds, cfg) * 1000, crossing: applyClamp(lu.virtualSystemDwellSeconds, cfg) * 1000 });
  // the fallback clamp spec == LUR's (key, default, min AND max)
  const { CLOCK_KEYS, clockSpec } = require("../src/_secondary/livingCombatPilots/callEngine");
  for (const [name, lurSpec] of [["transit", lu.virtualTransitSeconds], ["crossing", lu.virtualSystemDwellSeconds]]) {
    const mine = clockSpec(CLOCK_KEYS[name]);
    for (const field of ["key", "fallback", "min", "max", "integer"]) assert.equal(mine[field], lurSpec[field], `${name}.${field}`);
  }
  const saved = { t: config.livingUniverseVirtualTransitSeconds, c: config.livingUniverseVirtualSystemDwellSeconds };
  try {
    for (const setup of [() => { delete config.livingUniverseVirtualTransitSeconds; delete config.livingUniverseVirtualSystemDwellSeconds; },
      () => { config.livingUniverseVirtualTransitSeconds = 40; config.livingUniverseVirtualSystemDwellSeconds = 0; },
      () => { config.livingUniverseVirtualTransitSeconds = "x"; config.livingUniverseVirtualSystemDwellSeconds = 30.5; }]) {
      setup();
      const { transit, crossing } = lur(config);
      const f = engineFixture({ near: { system: 3, jumps: 2 } }, { clock: false });
      const at = f.clock;
      f.shoot();
      assert.equal(f.manager.list()[0].wings.get("near").etaAtMs, at + 30_000 + 2 * transit + 3 * crossing);
    }
  } finally {
    for (const [key, value] of [["livingUniverseVirtualTransitSeconds", saved.t], ["livingUniverseVirtualSystemDwellSeconds", saved.c]]) {
      if (value === undefined) delete config[key]; else config[key] = value;
    }
  }
});

test("H2: only far wings -> 'wave reason=no-near-wing' once, 0 sent; the next wave tries again only at its due time (H5)", () => {
  const f = engineFixture({ detour: { system: 4, jumps: 8 }, far: { system: 10, jumps: 9 } });
  f.shoot();
  assert.equal(f.manager.list()[0].wings.size, 0);
  assert.equal(f.count(/event=wave wave=0 reason=no-near-wing/), 1);
  assert.equal(f.count(/reason=no-wing/), 0, "no-near-wing, not the generic no-wing");
  for (let t = 0; t < 4; t++) { f.clock += 25_000; f.manager.tick(f.clock); }   // +100 s: no retry storm before the due time
  assert.equal(f.count(/event=wave wave=1/), 0);
  f.clock += 20_000; f.manager.tick(f.clock);                                 // +120 s: wave 1 is due
  assert.equal(f.count(/event=wave wave=1 reason=no-near-wing/), 1);
  for (let t = 0; t < 6; t++) { f.clock += 10_000; f.manager.tick(f.clock); }
  assert.equal(f.count(/event=wave wave=1/), 1, "one line per wave");
  assert.equal(f.manager.list()[0].state, "live", "the call itself goes on by its normal end rules");
});

test("P1 cost: route searches per wave <= min(near candidates, 16); wings outside the 5-jump ring are never route-searched", () => {
  const wings = {};
  for (let i = 0; i < 40; i++) wings[`n${i}`] = { system: 2 + (i % 4), jumps: 1 + (i % 4), power: 0.01 };
  for (let i = 0; i < 100; i++) wings[`x${i}`] = { system: 8 + (i % 5), jumps: 7 + (i % 5) };
  const f = engineFixture(wings);
  let jumps = 0;
  const original = f.engine.ops.jumpsTo;
  f.engine.ops.jumpsTo = (...args) => { jumps++; return original(...args); };
  f.shoot();
  assert.ok(jumps <= 16, `jumpsTo calls in wave 0: ${jumps}`);
  assert.equal(f.paths.filter(id => id && id.startsWith("x")).length, 0, "no far wing's route is searched");
  assert.ok(f.picked().length >= 1 && f.picked().every(id => id.startsWith("n")));
});

// ── part 2: the manager's wave rule against fakes ───────────────────────────────────────────────────────────────────────
const GRAPH = { 1: [2], 2: [1, 3, 8], 3: [2, 4], 4: [3, 5], 5: [4, 6], 6: [5, 7], 7: [6], 8: [2] };

function fixture({ free } = {}) {
  const f = { clock: 10_000_000, lines: [], picked: [], engaged: [], returns: [],
    free: free || Array.from({ length: 16 }, (_, i) => `w${i + 1}`),
    wings: new Map(), owned: new Set(), power: new Map(), shipsOf: new Map(), pilots: new Map() };
  const ops = {
    attackerProfile: args => ({ strength: args.mass ? Math.sqrt(args.mass / 1e6) : 2, cls: { rank: 0, effective: 0 } }),
    highestClass: list => list.filter(Boolean)[0] || null,
    session: id => ({ online: true, shipID: 700 + id, systemID: 1, inSpace: true }),
    isLawful: id => id === 8,
    neighbors: id => GRAPH[id] || [],
    pilotsOfFaction: systemID => f.pilots.get(systemID) || 0,
    anchorNear: systemID => systemID * 1000,
    hullOf: id => `hull-${id}`,
    pickWings(request) {
      f.picked.push(request);
      const take = f.free.splice(0, request.limit);
      for (const id of take) {
        f.wings.set(id, { systemID: 3, materialized: true, arrived: false, status: "outbound" });
        f.owned.add(id); f.power.set(id, 10);
      }
      return take;
    },
    wingPos: id => f.wings.get(id) || null,
    wingPower: id => f.power.has(id) ? f.power.get(id) : null,
    weaponsTimerLeftMs: () => 0,
    routeOk: () => true,
    redirect: () => true,
    returnHome(id, ownerID, at) { f.returns.push({ id, at }); },
    owned: id => f.owned.has(id),
    engage(call, ids, targets, at) { f.engaged.push({ ids, targets, at }); },
    clearOrders() {},
    rejoin: () => true,
    attackerShips: (call, systemID) => (f.shipsOf.get(call.attacker.characterID) || []).filter(s => s.systemID === systemID).map(s => s.itemID),
    npcAttackers: () => [901],
    jumpsTo: () => 1,
    gates: systemID => [systemID * 10 + 1],
  };
  f.manager = createCallManager({ now: () => f.clock, log: { info: line => f.lines.push(line) }, ops, fleetOf: () => 0 });
  f.report = (o = {}) => f.manager.report({ factionID: 500011, victimFlightID: "v1", victimRole: "hauler", attackerCharacterID: 42,
    systemID: 1, position: { x: 1, y: 2, z: 3 }, attackerEntityID: 5001, ...o });
  f.call = () => f.manager.list()[0];
  f.wave = n => [...f.call().wings.values()].filter(w => w.wave === n).map(w => w.flightID);
  f.run = (ms, step = 30_000) => { for (let t = 0; t < ms; t += step) { f.clock += step; f.manager.tick(f.clock); } };
  // the wave's wings land on the attacker's grid (system 1, where his ship is) and engage
  f.land = ids => {
    f.shipsOf.set(42, [{ itemID: 8001, systemID: 1 }]);
    for (const id of ids) { f.wings.set(id, { systemID: 1, materialized: true, arrived: true, status: "arrived" }); f.manager.wingArrived(id); }
  };
  return f;
}

test("H3 RED-FIRST (Test Orch TO-4): wave 0 still travelling for 10+ min -> 0 further waves", () => {
  const f = fixture();
  f.report();
  assert.equal(f.picked.length, 1);
  f.run(12 * MIN);
  assert.equal(f.picked.length, 1, "no timer wave while the sent wings travel");
  assert.ok(f.wave(0).every(id => f.call().wings.get(id).state === "travelling"));
});

test("H4 RED-FIRST: wave 0 landed and fighting holds wave 1; all of it dead -> wave 1 at the next due tick", () => {
  const f = fixture();
  f.report();
  const first = f.wave(0);
  f.land(first);
  assert.ok(first.every(id => f.call().wings.get(id).state === "fighting"));
  f.run(10 * MIN);
  assert.equal(f.picked.length, 1, "no wave 1 while wave 0 fights");
  for (const id of first) { f.wings.delete(id); f.owned.delete(id); }     // all four die
  f.clock += 1000; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 2, "wave 1 at the next due tick");
  assert.equal(f.picked[1].wave, 1);
  assert.equal(f.picked[1].stepRank, 2, "class step-up per wave as today");
});

test("H4b: one wing of wave 0 dead, the others still fighting -> still no wave", () => {
  const f = fixture();
  f.report();
  const first = f.wave(0);
  f.land(first);
  f.wings.delete(first[0]); f.owned.delete(first[0]);
  f.run(10 * MIN);
  assert.equal(f.picked.length, 1);
});

test("H5: wave 0 found no wing -> wave 1 goes at its due time (+2 min), not earlier", () => {
  const f = fixture({ free: [] });
  f.report();
  assert.equal(f.call().wings.size, 0);
  f.clock += 2 * MIN - 1; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 1);
  f.clock += 1; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 2);
});

test("H6 RED-FIRST: a landed wave down 25 % of its power since landing has failed -> wave 1 within one tick; not losing -> none", () => {
  const f = fixture();
  f.report();
  const first = f.wave(0);
  f.land(first);
  for (const id of first) f.power.set(id, 8);           // -20 %: still fighting
  f.run(8 * MIN);
  assert.equal(f.picked.length, 1, "not losing (yet): no wave");
  for (const id of first) f.power.set(id, 7.5);         // -25 %
  f.clock += 1000; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 2);
  assert.ok(first.every(id => f.call().wings.get(id).state === "failed" && f.call().wings.get(id).failReason === "down25"));
});

test("H6b: the 25 % is counted from the wing's own power at landing", () => {
  const f = fixture();
  f.report();
  const first = f.wave(0);
  for (const id of first) f.power.set(id, 6);            // it landed already damaged: 6 is its baseline
  f.land(first);
  for (const id of first) f.power.set(id, 5);            // -17 % of 6
  f.run(8 * MIN);
  assert.equal(f.picked.length, 1);
});

test("H7 (IPL S1): a sent wing sent home mid-way, or no longer owned by the call, has failed -> next wave at its due time", () => {
  const f = fixture();
  f.report();
  const [a, b, c, d] = f.wave(0);
  for (const id of [a, b]) f.wings.get(id).status = "returning";   // sent home mid-way
  f.wings.get(c).status = "returned";
  f.owned.delete(d);                                               // lost on the way (journey gone)
  f.clock += 2 * MIN - 1; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 1, "not before the due time");
  assert.equal(f.call().wings.get(a).state, "failed");
  assert.equal(f.call().wings.get(a).failReason, "sent-home");
  f.clock += 1; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 2, "wave 1 at +2 min");
});

test("attacker escaped: a landed wing whose attacker left its system and was not re-found within 2 min has failed", () => {
  const f = fixture();
  f.report();
  const first = f.wave(0);
  f.land(first);
  f.clock += 3 * MIN; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 1);
  f.manager.onEntered(42, 700 + 42, 2, 0, 25);       // he jumps to system 2; no F pilot there: no sighting, no re-aim
  f.run(90_000, 15_000);
  assert.equal(f.picked.length, 1, "within 2 min: the wing still holds");
  f.run(45_000, 15_000);
  assert.equal(f.picked.length, 2, "2 min unseen: failed -> wave 1");
  assert.equal(f.call().wings.get(first[0]).failReason, "escaped");
});

test("a sighting re-aims the escaped-from wings: travelling again, they hold the next wave", () => {
  const f = fixture();
  f.report();
  const first = f.wave(0);
  f.land(first);
  f.clock += 3 * MIN; f.manager.tick(f.clock);
  f.pilots.set(2, 1);
  f.manager.onEntered(42, 700 + 42, 2, 21, 25);      // seen by an F pilot in system 2: the call follows him
  f.run(5 * MIN);
  assert.equal(f.picked.length, 1);
  assert.ok(first.every(id => f.call().wings.get(id).state === "travelling"));
});

test("Monitor read: states landed -> fighting -> failed and cancelled at the end; failReason dead / lost", () => {
  const f = fixture();
  f.report();
  const [a, b, c, d] = f.wave(0);
  f.wings.get(d).status = "returning";                                   // sent home: nothing of wave 0 is on its way any more
  f.wings.set(a, { systemID: 3, materialized: true, arrived: true, status: "arrived" });
  f.manager.wingArrived(a);
  assert.equal(f.call().wings.get(a).state, "landed", "landed where he is not: holds the grid");
  f.wings.delete(b); f.owned.delete(b);                                  // destroyed on the way
  f.power.set(c, 0); f.wings.set(c, { systemID: 1, materialized: true, arrived: true, status: "arrived" });
  f.shipsOf.set(42, [{ itemID: 8001, systemID: 1 }]);
  f.manager.wingArrived(c);
  f.power.set(c, 0);
  f.clock += 2 * MIN; f.manager.tick(f.clock);
  const gone = f.manager.list()[0].failedWings || new Map();
  assert.equal((f.call().wings.get(b) || gone.get(b) || {}).failReason, "lost");
  assert.equal((f.call().wings.get(c) || gone.get(c) || {}).failReason, "dead", "all its hulls dead");
  assert.equal(f.call().wings.get(d).failReason, "sent-home");
  f.manager.onDocked(42, 60001, 1);
  f.clock += 31 * MIN; f.manager.tick(f.clock);
  assert.ok([...f.call().wings.values()].every(w => w.state === "cancelled"), "the call ended: every wing it sends home is cancelled");
});

test("C1 control: caps unchanged - failed wings that are still live count against the 12, wave 3 says reason=cap", () => {
  const f = fixture();
  f.report();
  for (let n = 0; n < 4; n++) {
    const ids = f.wave(n);
    f.land(ids);
    for (const id of ids) f.power.set(id, 1);            // beaten (down 90 %) but alive and still on the call
    f.clock += 5 * MIN; f.manager.tick(f.clock);
  }
  assert.equal(f.call().wings.size, 12);
  assert.equal(f.lines.filter(l => /event=wave wave=3 reason=cap/.test(l)).length, 1);
});

test("overdue diagnostic: a wing still travelling at > 3x its pick ETA is logged ONCE, no state change", () => {
  const f = engineFixture({ near: { system: 3, jumps: 2 } });
  f.shoot();
  const wing = f.manager.list()[0].wings.get("near");
  const eta = wing.etaAtMs - f.clock;
  for (let t = 0; t < 8; t++) { f.clock += Math.ceil(eta / 2); f.manager.tick(f.clock); }
  assert.equal(f.count(/flight=near .*event=overdue/), 1);
  assert.equal(wing.state, "travelling");
});
