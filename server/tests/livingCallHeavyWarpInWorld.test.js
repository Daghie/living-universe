"use strict";
// Bundle-17 integration (owed by LU Fights / LU Combat Pilot Logic): a HEAVY help-call wing warps in at weapon range, holds it and never
// trips the spawn leash. combat-w2 supplies the arrival range (npcFightFlying.heavyArrivalRangeMeters) and the range-holding flight
// (fightRoles "heavy"); combat-w3 supplies the call and the hook (livingProtectionCombat.engageAttackers: a follow order that may
// warp, at that range). Each is tested alone; this file runs both on one real scene with a real materialised battleship wing.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");

const KM = 1000;
const LEASH_METERS = 150 * KM;       // the spawn leash a called hull is exempt from only while it holds an order
const distance = (a, b) => Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z);

// A one-battleship police wing (Rokh), called by a hit on the Angel hauler, standing at the gate with the attacker `offset` away.
function stage(t, { offset = 400 * KM } = {}) {
  const fightRoles = require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles;
  fightRoles.reset();
  t.after(() => fightRoles.reset());
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  const f = G.setup(t, { role: "police", profileName: "jita_police_command_rokh_v4", wings: [{ flightID: "guard", size: 1 }] });
  f.client.homeFactionID = G.ANGELS;
  f.runtime.protection.callManager.reset();
  t.after(() => f.runtime.protection.callManager.reset());
  f.hostility.markHostile(G.OWNER, G.ANGELS);
  f.prey.session = { characterID: G.OWNER };
  const sessions = require("../src/services/chat/sessionRegistry");
  const session = { characterID: G.OWNER, socket: { destroyed: false }, _space: { shipID: f.prey.itemID, systemID: G.UTOPIA } };
  sessions.register(session);
  t.after(() => sessions.unregister(session));
  // The engine's own hit hook for the hauler (a virtual flight has no hull; the hook only needs the target's identity).
  f.client.entityIDs = [];
  f.hit = (at = f.clock.now) => {
    f.state.actors.hauler.liveEntityID = 8101;
    const target = { itemID: 8101, kind: "ship", nativeNpc: true, systemID: G.UTOPIA, livingUniverseFlightID: "client",
      livingUniverseActorID: "hauler", warFactionID: G.ANGELS, position: { ...f.gate.position } };
    return f.runtime.protection.reportHit(target, f.prey, at, { playerCharacterID: G.OWNER });
  };
  f.prey.position = { ...f.gate.position, x: f.gate.position.x + offset };
  return { f, fightRoles, lines, hull: id => f.scene.getEntityByID(id) };
}

// Drive the call: protection tick (the calls' clock), journey ticks, scene tick, until the wing has landed on the grid.
function flyToGrid(f, steps = 3000) {
  let now = f.clock.now;
  for (let i = 0; i < steps; i++) {
    now += 1000; f.clock.now = now;
    f.scene.tick(now);
    f.runtime.protection.tick(now);
    f.runtime._testing.resetMaterializationBudget();
    for (const g of f.guards) if (g.missionJourney) f.runtime.journeys.tick(f.space, g, Math.max(now, g.nextTransitionAtMs));
    if (f.guard.missionJourney?.status === "arrived" && f.guard.materialized) break;
  }
  return now;
}

// Fly the landed wing on: scene tick, protection tick (the call's clock), then the hull's own think. Returns what the heavy did.
function fightFor(s, seconds) {
  const { f } = s;
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const id = f.guard.entityIDs[0];
  const trace = { warped: false, landing: null, afterLanding: [], id };
  let now = f.clock.now;
  for (let i = 0; i < seconds; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now); f.runtime.protection.tick(now);
    const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0;
    behavior.tickControllersByEntityID(f.scene, [id], now);
    const e = s.hull(id);
    if (e.mode === "WARP" || e.warpState || e.pendingWarp) { trace.warped = true; continue; }
    if (trace.warped && trace.landing === null) trace.landing = distance(e, f.prey);
    if (trace.landing !== null) trace.afterLanding.push(distance(e, f.prey));
  }
  return trace;
}

// rangeMeters: what the hull's fit says its range is (null = the real fit); expect: where it must land and hold.
for (const { name, rangeMeters, expectMeters } of [
  { name: "a Rokh with its own fit (about 20 km)", rangeMeters: null, expectMeters: null },
  { name: "a battleship fit for 90 km", rangeMeters: 90 * KM, expectMeters: 90 * KM },
  { name: "a battleship fit for 140 km is held to 100 km", rangeMeters: 140 * KM, expectMeters: 100 * KM },
]) {
  test(`a heavy help-call wing warps in at weapon range and holds it without a leash trip: ${name}`, { skip }, t => {
    const s = stage(t);
    const { f } = s;
    const range = require("../src/space/npc/npcEngagementRange");
    const real = range.resolveNpcEngagementRangeMeters;
    if (rangeMeters) {
      t.mock.method(range, "resolveNpcEngagementRangeMeters", e => (e.livingUniverseFlightID === "guard" ? rangeMeters : real(e)));
    }
    f.hit();
    flyToGrid(f);
    assert.equal(f.guard.missionJourney?.status, "arrived", `the wing arrived (${f.guard.lastError} ${f.guard.phase})`);
    const id = f.guard.entityIDs[0];
    const heavy = s.hull(id);
    const fightFlying = require("../src/space/npc/npcFightFlying");
    const arrival = fightFlying.heavyArrivalRangeMeters(heavy);   // W2: its weapon range, at most 100 km
    assert.ok(arrival >= 15 * KM && arrival <= 100 * KM, `a battleship has an arrival range inside 100 km (got ${arrival})`);
    if (expectMeters) assert.equal(Math.round(arrival), expectMeters);
    assert.ok(distance(heavy, f.prey) > 250 * KM, "the attacker is further off than the call may close on foot: the wing has to warp");

    const trace = fightFor(s, 240);
    const controller = require("../src/space/npc/npcService").getControllerByEntityID(id);
    const hold = trace.afterLanding.slice(5);                      // settled: the first seconds after the landing
    assert.equal(trace.warped, true, "the heavy warped to the attacker");
    // W3 asks for the landing at the weapon range; W2's flight then keeps it. (A landing 3 km off is a hull in the attacker's face.)
    assert.ok(Math.abs(trace.landing - arrival) <= 6 * KM,
      `lands at its weapon range ${Math.round(arrival / KM)} km (landed ${Math.round(trace.landing / KM)} km off)`);
    assert.ok(hold.length >= 60, "and stays on the grid long enough to be judged");
    assert.ok(Math.min(...hold) >= arrival - 8 * KM, `holds the range: closest ${Math.round(Math.min(...hold) / KM)} km`);
    assert.ok(Math.max(...hold) <= 100 * KM + 6 * KM, `and stays inside 100 km: furthest ${Math.round(Math.max(...hold) / KM)} km`);
    // No leash trip: it ended up further from its spawn point than the 150 km spawn leash, and the order that exempts it still stands.
    assert.ok(distance(heavy, { position: controller.homePosition }) > LEASH_METERS, "it is beyond the spawn leash (so the exemption is what is tested)");
    // (A leash trip drops the target and sends the hull home: it has the attacker as its target and is still flying after him.)
    assert.equal(controller.currentTargetID, f.prey.itemID, "no leash trip: still on the attacker, not heading home");
    assert.equal(heavy.mode, "FOLLOW");
    assert.equal(controller.manualOrder?.type, "follow", "still under the call's order");
    assert.equal(controller.manualOrder?.targetID, f.prey.itemID);
    assert.ok(s.hull(id), "the hull is still on the grid");
  });
}
