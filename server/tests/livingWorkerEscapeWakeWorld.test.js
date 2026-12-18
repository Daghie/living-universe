"use strict";
// Live E4/E5 on c67c5799 (IPL, 1 Nov 2026): a shot LU hauler decided its escape warp, then sat in mode STOP for 90 s.
// The shot also wakes the hull (livingCombatPilotsRuntime -> livingCombatTransition.promote: nativeAmbient ->
// nativeCombat), and from then on the NPC behaviour loop thinks for it and gives it its own movement, which
// overrode the flight layer's align / warp (E4) and burn (E5). A worker hull flees by its flight
// (npcEngagementPolicy.fleesByFlight): while the escape ladder flies it, the behaviour loop must not move it.
//
// Real scene, real staged hull (the E4 '/population stage gate 1 120 celestial' hook), real wake, real behaviour loop.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");

function capture(t) {
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  return lines;
}

// The Archangels hauler of the fixture, staged beside a celestial in Utopia (the E4/E5 setup), with the player on its grid.
function stagedHauler(t) {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const npc = require("../src/space/npc/npcService");
  // The stage hook takes a flight crossing the system (not at its route end): Home -> Utopia -> Litom.
  const data = require("../src/space/worldData");
  const gateBetween = (x, y) => data.getStargatesForSystem(x).find(g => g.destinationSolarSystemID === y);
  const ids3 = [G.HOME, G.UTOPIA, G.LITOM];
  const transit = { routeID: "ipl-transit-home-utopia-litom", kind: "network", systemIDs: ids3,
    endpointStationIDs: [f.patrol.endpointStationIDs[0], f.trade.endpointStationIDs[1]],
    edges: ids3.slice(1).map((id, i) => ({ sourceSystemID: ids3[i], destinationSystemID: id,
      sourceGateID: gateBetween(ids3[i], id).itemID, destinationGateID: gateBetween(id, ids3[i]).itemID })) };
  f.runtime._testing.setRouteDefinitionsForTest([f.trade, f.patrol, transit]);
  f.trade = transit;
  // A real hauler spawn group (livingStageGateHoldWorld uses the same one); the fixture's client carries none.
  Object.assign(f.client, { spawnGroupID: "living_jita_hauler_standard", routeID: transit.routeID, currentSystemID: G.UTOPIA, currentNodeIndex: 1, direction: 1,
    phase: "virtual_crossing", nextTransitionAtMs: f.NOW + 60_000 });
  // Only the hauler may be staged (the police wing's patrol also crosses Utopia).
  for (const g of f.guards) g.encounterID = "ipl-test-hold";
  f.runtime.machines.rebuildFlightSchedule(f.NOW);
  f.runtime._testing.resetMaterializationBudget();
  const staged = f.runtime.stageFlightsForPresence(f.space, G.UTOPIA, 1, 99, f.NOW, true, { celestial: true, parkSeconds: 120 });
  for (const g of f.guards) delete g.encounterID;
  assert.deepEqual([...staged], [f.client.flightID], `the hauler is staged: ${JSON.stringify(staged.rejected || staged)}`);
  assert.equal(f.client.phase, "gate_arrival");
  t.after(() => f.runtime.machines.cleanupPhysicalFlight(f.client));
  const ids = f.client.entityIDs.slice();
  const hull = f.scene.getEntityByID(ids[0]);
  assert.ok(hull, "the hauler hull is in the scene");
  // The player sits 15 km off the hull (as in the live run), on its grid.
  f.prey.position = { x: hull.position.x + 15_000, y: hull.position.y, z: hull.position.z };
  return { f, npc, ids, hull };
}

// SPEC-local-sign-on-materialize-20261103 C4: the LOCAL sign is for miners. A hauler that materializes with a hostile
// already in null-sec local gets no LOCAL warning (LOCK and LANDING cover haulers).
test("local sign C4: a hauler materializing with a hostile in null-sec local gets no LOCAL warning", { skip }, t => {
  const pilotEvents = require("../src/space/liveEvents/livingPilotEvents");
  const lines = [];
  const pilotLog = require("../src/_secondary/livingPilotLog/livingPilotLog");
  t.mock.method(pilotLog, "logPilotState", fields => { lines.push(fields); });
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const data = require("../src/space/worldData");
  assert.ok(Number(data.getSolarSystemByID(G.UTOPIA).security) < 0.0, "null-sec");
  // Hostile by standing (no shot), as the LOCAL sign judges him.
  const standings = require("../src/services/character/standingRuntime");
  t.mock.method(standings, "getCharacterEffectiveStanding", characterID => ({ standing: Number(characterID) === f.OWNER ? -10 : 0 }));
  f.hostility._reset();
  pilotEvents.emitPlayerEvent("playerEnteredSystem", f.prey, G.UTOPIA, null, f.NOW);
  const warnings = f.runtime.pilots.warnings;
  assert.ok(warnings.hostilesInLocal(G.UTOPIA), "the player is on record in local");
  assert.equal(f.hostility.isHostile(f.OWNER, f.ANGELS, f.NOW), true, "and hostile to the hauler's faction");
  const gateBetween = (x, y) => data.getStargatesForSystem(x).find(g => g.destinationSolarSystemID === y);
  const ids3 = [G.HOME, G.UTOPIA, G.LITOM];
  const transit = { routeID: "ipl-transit-home-utopia-litom", kind: "network", systemIDs: ids3,
    endpointStationIDs: [f.patrol.endpointStationIDs[0], f.trade.endpointStationIDs[1]],
    edges: ids3.slice(1).map((id, i) => ({ sourceSystemID: ids3[i], destinationSystemID: id,
      sourceGateID: gateBetween(ids3[i], id).itemID, destinationGateID: gateBetween(id, ids3[i]).itemID })) };
  f.runtime._testing.setRouteDefinitionsForTest([f.trade, f.patrol, transit]);
  Object.assign(f.client, { spawnGroupID: "living_jita_hauler_standard", routeID: transit.routeID, currentSystemID: G.UTOPIA,
    currentNodeIndex: 1, direction: 1, phase: "virtual_crossing", nextTransitionAtMs: f.NOW + 60_000 });
  for (const g of f.guards) g.encounterID = "ipl-test-hold";
  f.runtime.machines.rebuildFlightSchedule(f.NOW);
  f.runtime._testing.resetMaterializationBudget();
  const staged = f.runtime.stageFlightsForPresence(f.space, G.UTOPIA, 1, 99, f.NOW, true, { celestial: true, parkSeconds: 120 });
  for (const g of f.guards) delete g.encounterID;
  t.after(() => f.runtime.machines.cleanupPhysicalFlight(f.client));
  assert.deepEqual([...staged], [f.client.flightID]);
  assert.equal(f.client.materialized, true, "the hauler materialized with the hostile in local");
  assert.equal(f.client.family, "hauler");
  assert.equal(lines.some(line => line.flightID === f.client.flightID && line.reason === "local"), false);
  assert.equal(warnings.isAlerted(f.client.flightID, f.NOW), false);
});

// One second of the world: the scene, the flight (escape ladder first), then the hull's controller.
function second(f, ids, now) {
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  f.clock.now = now;
  f.scene.tick(now);
  f.runtime.machines.tickPhysical(f.space, f.trade, f.client, now);
  for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
  behavior.tickControllersByEntityID(f.scene, ids, now);
}

function escapeWarpRow(t, role) {
  const { f, npc, ids, hull } = stagedHauler(t);
  if (role) hull.npcRole = role;
  const lines = capture(t);
  const stops = [];
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  const realStop = port.stop;
  t.mock.method(port, "stop", (entity, ...rest) => { if (ids.includes(entity?.itemID)) stops.push(f.clock.now); return realStop.call(port, entity, ...rest); });

  let now = f.NOW + 10_000;
  f.clock.now = now;
  assert.equal(npc.noteNpcIncomingAggression(hull, f.prey, now).success, true, "the shot lands");
  assert.equal(npc.getControllerByEntityID(ids[0]).runtimeKind, "nativeCombat", "the shot woke the hull (the live 'dormant->awake reason=shot')");
  const modes = [], phases = [];
  for (let i = 0; i < 30; i++) {
    now += 1000;
    second(f, ids, now);
    phases.push(f.client.phase);
    modes.push(f.scene.getEntityByID(ids[0])?.mode || "gone");
    if (!f.client.materialized || /warping/.test(f.client.phase)) break;
  }
  const decisions = lines.filter(l => l.includes("[LivingFlee]") && /decision=warp-(station|celestial)/.test(l));
  assert.ok(decisions.length >= 1, "the escape decided a warp");
  assert.equal(decisions.length, 1, `one warp decision, not re-decided while aligning: ${decisions.join(" | ")}`);
  assert.deepEqual(stops, [], `the behaviour loop never stopped the escaping hull (modes ${modes.join(",")})`);
  assert.ok(!f.client.materialized || phases.some(p => /warping/.test(p)) || modes.includes("WARP"),
    `it warped within 30 s (phases ${[...new Set(phases)].join(",")}, modes ${[...new Set(modes)].join(",")})`);
}

test("a shot staged hauler that decided its escape warp aligns and warps; the woken hull is not stopped by the behaviour loop", { skip }, t => escapeWarpRow(t));

// Live E5 x3 + E4 085017 on ddc60ea6 (1 Nov 2026): a hauler flight mixes hauler and market_operator hulls
// (hauling_market); the market operator had no lease protection, so the woken hull was stopped every think.
test("a shot MARKET OPERATOR hull of a hauler flight warps out too; the behaviour loop does not stop it", { skip }, t => escapeWarpRow(t, "market_operator"));
test("a shot MANUFACTURER hull of a hauler flight warps out too; the behaviour loop does not stop it", { skip }, t => escapeWarpRow(t, "manufacturer"));

function burnOutRow(t, role) {
  const { f, npc, ids, hull } = stagedHauler(t);
  if (role) hull.npcRole = role;
  const lines = capture(t);
  const stops = [];
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  const realStop = port.stop;
  t.mock.method(port, "stop", (entity, ...rest) => { if (ids.includes(entity?.itemID)) stops.push(f.clock.now); return realStop.call(port, entity, ...rest); });
  // A Warp Disruptor from the player (20 km + 5 km falloff), as the live E5 Warp Disruptor II.
  if (!(f.prey.activeModuleEffects instanceof Map)) f.prey.activeModuleEffects = new Map();
  f.prey.activeModuleEffects.set(77, { moduleID: 77, hostileMaxRangeMeters: 20_000, hostileFalloffMeters: 5_000, targetID: hull.itemID });
  hull.hostileModuleState = { incomingEffects: new Map([["e5", { family: "warpDisruptor", rangeMultiplier: 1,
    sourceBallID: f.prey.itemID, moduleID: 77 }]]), warpScrambleStatus: 1 };
  let now = f.NOW + 10_000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(hull, f.prey, now);
  const range = () => { const h = f.scene.getEntityByID(ids[0]); return h ? Math.hypot(h.position.x - f.prey.position.x,
    h.position.y - f.prey.position.y, h.position.z - f.prey.position.z) : NaN; };
  const ranges = [], modes = [], reasons = [];
  for (let i = 0; i < 30; i++) {
    now += 1000;
    second(f, ids, now);
    ranges.push(Math.round(range()));
    modes.push(f.scene.getEntityByID(ids[0])?.mode || "gone");
    reasons.push(f.client.lastTransitionReason);
  }
  // The [LivingFlee] line is written once per ladder step; the escape keeps its step per flight id for the life of the
  // runtime, so a row after another burn-out row of the same fixture flight sees only the per-pass reason.
  assert.ok(lines.some(l => l.includes("[LivingFlee]") && l.includes("decision=burn-out")) || reasons.includes("fleeing-burn-out"),
    `the ladder burns out (${lines.filter(l => /\[Living(Flee|Pilot)\]/.test(l)).join(" | ")}; reasons ${[...new Set(reasons)].join(",")}; modes ${modes.join(",")})`);
  assert.deepEqual(stops, [], `no behaviour-loop stop while burning (modes ${modes.join(",")})`);
  // The last 20 s: at least 60% of the hull's top speed on average (live: a GOTO/STOP flip gave ~30-50 m/s of ~150).
  const top = Number(f.scene.getEntityByID(ids[0])?.maxVelocity) || 0;
  assert.ok(top > 0, "the hull has a top speed");
  const gained = ranges[29] - ranges[9];
  assert.ok(gained >= 0.6 * top * 20, `range grew ${gained} m in 20 s at top speed ${Math.round(top)} m/s (ranges ${ranges.join(",")})`);
}

test("a shot staged hauler pointed by a disruptor burns out at about its top speed; the woken hull is not stopped (E5 shape)", { skip }, t => burnOutRow(t));

test("a shot MARKET OPERATOR hull pointed by a disruptor burns out at about its top speed (live E5 x3 on ddc60ea6)", { skip }, t => burnOutRow(t, "market_operator"));

// The runtime reads "pointed" from the hull's derived warpScrambleStatus attribute (hostileModuleRuntime), which a fake
// incoming effect does not set; mirror the effect's status there, as a real point would.
function scrambleFrom(t, hull) {
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  const real = hostile.isEntityWarpScrambled;
  t.mock.method(hostile, "isEntityWarpScrambled", entity => (entity && entity.itemID === hull.itemID &&
    Number(entity.hostileModuleState?.warpScrambleStatus) > 0) || real.call(hostile, entity));
}

// Live E5 #1 on 974bfb51 (1 Nov 2026): the lock warning chose a warp, the Warp Disruptor landed a second later while the
// hull aligned, and the ladder left it to the combat pin for good (held-in-combat: no burn, no warp). A disruptor can
// be outrun: it burns out first, then warps.
function pointedWhileAligningRow(t, role) {
  const { f, npc, ids, hull } = stagedHauler(t);
  if (role) hull.npcRole = role;
  scrambleFrom(t, hull);
  const lines = capture(t);
  let now = f.NOW + 10_000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(hull, f.prey, now);
  now += 1000;
  second(f, ids, now);
  assert.ok(lines.some(l => l.includes("[LivingFlee]") && /decision=warp-(station|celestial)/.test(l)), "the escape chose a warp first");
  assert.equal(f.client.phase, "aligning", "it is aligning when the point lands");
  if (!(f.prey.activeModuleEffects instanceof Map)) f.prey.activeModuleEffects = new Map();
  f.prey.activeModuleEffects.set(78, { moduleID: 78, hostileMaxRangeMeters: 20_000, hostileFalloffMeters: 5_000, targetID: hull.itemID });
  hull.hostileModuleState = { incomingEffects: new Map([["e5b", { family: "warpDisruptor", rangeMultiplier: 1,
    sourceBallID: f.prey.itemID, moduleID: 78 }]]), warpScrambleStatus: 1 };
  const range = () => { const h = f.scene.getEntityByID(ids[0]); return h ? Math.hypot(h.position.x - f.prey.position.x,
    h.position.y - f.prey.position.y, h.position.z - f.prey.position.z) : NaN; };
  const ranges = [], reasons = [];
  for (let i = 0; i < 20; i++) {
    now += 1000;
    second(f, ids, now);
    ranges.push(Math.round(range()));
    reasons.push(f.client.lastTransitionReason);
  }
  assert.ok(!reasons.includes("held-in-combat"), `not left to the combat pin (reasons ${[...new Set(reasons)].join(",")})`);
  assert.ok(reasons.includes("fleeing-burn-out"), `it burns out of the disruptor (reasons ${[...new Set(reasons)].join(",")})`);
  const top = Number(f.scene.getEntityByID(ids[0])?.maxVelocity) || 0;
  assert.ok(ranges[19] - ranges[4] >= 0.6 * top * 15, `range grew ${ranges[19] - ranges[4]} m in 15 s at top speed ${Math.round(top)} m/s (ranges ${ranges.join(",")})`);
  // Out of the point (the fixture has no real module to run out of range): the ladder plans its warp again and leaves.
  f.prey.activeModuleEffects.delete(78);
  hull.hostileModuleState = { incomingEffects: new Map(), warpScrambleStatus: 0 };
  const phases = [];
  for (let i = 0; i < 40 && f.client.materialized && !/warping/.test(f.client.phase); i++) { now += 1000; second(f, ids, now); phases.push(f.client.phase); }
  assert.ok(!f.client.materialized || /warping/.test(f.client.phase), `it warps once the point is gone (phases ${[...new Set(phases)].join(",")})`);
}

test("a hauler that chose its warp and is then pointed by a disruptor while aligning burns out (not pinned)", { skip }, t => pointedWhileAligningRow(t));
test("the same for a market operator: pointed while aligning, it burns out (live E5 #1 on 974bfb51)", { skip }, t => pointedWhileAligningRow(t, "market_operator"));

// CPL controls for the same fix: a SCRAM while aligning still holds it (no burn); a disruptor on a hiding flight shot again burns.
function pointHull(f, hull, family, status) {
  if (!(f.prey.activeModuleEffects instanceof Map)) f.prey.activeModuleEffects = new Map();
  f.prey.activeModuleEffects.set(79, { moduleID: 79, hostileMaxRangeMeters: 20_000, hostileFalloffMeters: 5_000, targetID: hull.itemID });
  hull.hostileModuleState = { incomingEffects: new Map([["pt", { family, rangeMultiplier: 1, sourceBallID: f.prey.itemID, moduleID: 79 }]]),
    warpScrambleStatus: status };
}

test("CPL control: a hauler that chose its warp and is then SCRAMMED while aligning stays held (no burn, no warp)", { skip }, t => {
  const { f, npc, ids, hull } = stagedHauler(t);
  scrambleFrom(t, hull);
  let now = f.NOW + 10_000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(hull, f.prey, now);
  now += 1000;
  second(f, ids, now);
  assert.equal(f.client.phase, "aligning", "it is aligning when the scram lands");
  pointHull(f, hull, "warpScrambler", 2);
  const reasons = [], phases = [];
  for (let i = 0; i < 15; i++) { now += 1000; second(f, ids, now); reasons.push(f.client.lastTransitionReason); phases.push(f.client.phase); }
  assert.ok(!reasons.includes("fleeing-burn-out"), `a scram is not burned out of (reasons ${[...new Set(reasons)].join(",")})`);
  assert.ok(!phases.some(p => /warping/.test(p)), `no warp under a scram (phases ${[...new Set(phases)].join(",")})`);
});

test("CPL control: a hiding hauler shot again while pointed by a disruptor burns out (not pinned)", { skip }, t => {
  const { f, npc, ids, hull } = stagedHauler(t);
  scrambleFrom(t, hull);
  // It hides beside a celestial only when no station may take it (its route station always may): no station in this scene.
  const statics = f.scene.staticEntities;
  f.scene.staticEntities = statics.filter(entity => entity.kind !== "station");
  t.after(() => { f.scene.staticEntities = statics; });
  let now = f.NOW + 10_000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(hull, f.prey, now);
  for (let i = 0; i < 120 && !(f.client.flee && f.client.flee.hiding); i++) { now += 1000; second(f, ids, now); }
  assert.ok(f.client.flee && f.client.flee.hiding, `it warped to a celestial and hides (phase ${f.client.phase}, reason ${f.client.lastTransitionReason})`);
  const h = f.scene.getEntityByID(ids[0]);
  f.prey.position = { x: h.position.x + 15_000, y: h.position.y, z: h.position.z };
  pointHull(f, h, "warpDisruptor", 1);
  now += 1000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(h, f.prey, now);
  const reasons = [];
  for (let i = 0; i < 10; i++) { now += 1000; second(f, ids, now); reasons.push(f.client.lastTransitionReason); }
  assert.ok(!reasons.includes("held-in-combat"), `not left to the combat pin (reasons ${[...new Set(reasons)].join(",")})`);
  assert.ok(reasons.includes("fleeing-burn-out"), `it burns out (reasons ${[...new Set(reasons)].join(",")})`);
});

// Test Orch (1 Nov): the live order exactly. A lock warning starts the escape (low-sec: leave at once), it chooses a
// warp, and a second later the point and one volley land. Disruptor: it burns out at once and warps once clear.
// Scram: it stays (no warp), one help call, no return fire. Both for a hauler and a market operator.
function lockThenPointRow(t, role, family) {
  const { f, npc, ids, hull } = stagedHauler(t);
  if (role) hull.npcRole = role;
  scrambleFrom(t, hull);
  const lines = capture(t);
  const w = f.runtime._testing.workerEscape();
  w.setStep(f.client.flightID, null);   // the ladder keeps its step per flight id across rows of this file
  let now = f.NOW + 10_000;
  f.clock.now = now;
  w.request(f.client.flightID, "lock", f.prey.itemID, now);
  now += 1000;
  second(f, ids, now);
  assert.ok(lines.some(l => l.includes("[LivingFlee]") && /decision=warp-(station|celestial)/.test(l)), "the lock warning chose a warp");
  assert.equal(f.client.phase, "aligning", "aligning when the point lands");
  pointHull(f, hull, family, family === "warpScrambler" ? 2 : 1);
  now += 1000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(hull, f.prey, now);
  const range = () => { const h = f.scene.getEntityByID(ids[0]); return h ? Math.hypot(h.position.x - f.prey.position.x,
    h.position.y - f.prey.position.y, h.position.z - f.prey.position.z) : NaN; };
  const ranges = [], reasons = [], phases = [];
  for (let i = 0; i < 20; i++) {
    now += 1000;
    second(f, ids, now);
    ranges.push(Math.round(range()));
    reasons.push(f.client.lastTransitionReason);
    phases.push(f.client.phase);
  }
  const top = Number(f.scene.getEntityByID(ids[0])?.maxVelocity) || 0;
  const firing = [...(f.scene.getEntityByID(ids[0])?.activeModuleEffects?.values() || [])].filter(e => Number(e.targetID) === f.prey.itemID);
  assert.deepEqual(firing, [], "it never fires back");
  assert.ok(!phases.some(p => /warping/.test(p)), `no warp while pointed (phases ${[...new Set(phases)].join(",")})`);
  if (family === "warpScrambler") {
    assert.ok(!reasons.includes("fleeing-burn-out"), `a scram is not burned out of (reasons ${[...new Set(reasons)].join(",")})`);
    // At most one help call per escape episode. (The help-call ledger is keyed by flight id and episode start, which is the
    // same fixture time in every row of this file, so a later row may log none; the live E6 readout counts exactly one.)
    const calls = lines.filter(l => l.includes("[LivingPilot]") && l.includes("reason=helpCall"));
    assert.ok(calls.length <= 1, `no repeated help call (${calls.join(" | ")})`);
    return;
  }
  assert.ok(!reasons.includes("held-in-combat"), `not left to the combat pin (reasons ${[...new Set(reasons)].join(",")})`);
  assert.ok(reasons.includes("fleeing-burn-out"), `it burns out (reasons ${[...new Set(reasons)].join(",")})`);
  assert.ok(ranges[19] - ranges[4] >= 0.6 * top * 15, `range grew ${ranges[19] - ranges[4]} m in 15 s at ${Math.round(top)} m/s (ranges ${ranges.join(",")})`);
  f.prey.activeModuleEffects.delete(79);
  hull.hostileModuleState = { incomingEffects: new Map(), warpScrambleStatus: 0 };
  const after = [];
  for (let i = 0; i < 40 && f.client.materialized && !/warping/.test(f.client.phase); i++) { now += 1000; second(f, ids, now); after.push(f.client.phase); }
  assert.ok(!f.client.materialized || /warping/.test(f.client.phase), `it warps once out of the point (phases ${[...new Set(after)].join(",")})`);
}
for (const role of ["hauler", "market_operator"]) {
  test(`lock warning -> warp chosen -> Warp DISRUPTOR + volley while aligning: a ${role} burns out at once, then warps`, { skip }, t => lockThenPointRow(t, role, "warpDisruptor"));
  test(`lock warning -> warp chosen -> Warp SCRAMBLER + volley while aligning: a ${role} stays, one help call, no return fire`, { skip }, t => lockThenPointRow(t, role, "warpScrambler"));
}

// LU Logic (c): a point on a flight already IN WARP changes nothing (the warp goes on; no burn, no pin).
test("a hauler already in warp when a disruptor effect appears keeps warping (unchanged: no burn, no pin)", { skip }, t => {
  const { f, npc, ids, hull } = stagedHauler(t);
  scrambleFrom(t, hull);
  f.runtime._testing.workerEscape().setStep(f.client.flightID, null);
  let now = f.NOW + 10_000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(hull, f.prey, now);
  for (let i = 0; i < 30 && !/warping/.test(f.client.phase); i++) { now += 1000; second(f, ids, now); }
  assert.match(f.client.phase, /warping/, "it is in warp");
  pointHull(f, hull, "warpDisruptor", 1);
  const reasons = [], phases = [];
  for (let i = 0; i < 5; i++) { now += 1000; second(f, ids, now); reasons.push(f.client.lastTransitionReason); phases.push(f.client.phase); }
  assert.ok(!reasons.includes("fleeing-burn-out") && !reasons.includes("held-in-combat"),
    `no burn, no pin while in warp (reasons ${[...new Set(reasons)].join(",")})`);
  assert.ok(phases.every(p => !/aligning/.test(p)), `the warp is not undone (phases ${[...new Set(phases)].join(",")})`);
});

// No regression: a SCRAM that lands before any decision still makes it stay (the disruptor-first case is the E5 rows above).
test("a hauler scrammed before any escape decision stays (no warp, no burn), as before", { skip }, t => {
  const { f, npc, ids, hull } = stagedHauler(t);
  scrambleFrom(t, hull);
  f.runtime._testing.workerEscape().setStep(f.client.flightID, null);
  pointHull(f, hull, "warpScrambler", 2);
  let now = f.NOW + 10_000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(hull, f.prey, now);
  const reasons = [], phases = [];
  for (let i = 0; i < 15; i++) { now += 1000; second(f, ids, now); reasons.push(f.client.lastTransitionReason); phases.push(f.client.phase); }
  assert.ok(!reasons.includes("fleeing-burn-out"), `no burn under a scram (reasons ${[...new Set(reasons)].join(",")})`);
  assert.ok(!phases.some(p => /warping/.test(p)), `no warp under a scram (phases ${[...new Set(phases)].join(",")})`);
});

test("control: a staged hauler that nobody shoots carries on its own trip after the hold (flight layer, unchanged)", { skip }, t => {
  const { f, ids } = stagedHauler(t);
  const npc = require("../src/space/npc/npcService");
  assert.equal(npc.getControllerByEntityID(ids[0])?.runtimeKind, "nativeAmbient", "not woken: the behaviour loop does not think for it");
  const phases = new Set();
  let now = f.NOW;
  for (let i = 0; i < 150 && f.client.materialized; i++) {
    now += 1000;
    second(f, ids, now);
    phases.add(f.client.phase);
    if (/warping/.test(f.client.phase)) break;
  }
  assert.ok(!f.client.materialized || [...phases].some(p => /align|warping/.test(p)),
    `after the 120 s hold it plans and flies its next warp (phases ${[...phases].join(",")})`);
});

test("a fighter wing with a C1 'leave' verdict: its woken hulls carry the lease and are not stopped by the behaviour loop", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  const lines = capture(t);
  const ids = f.guard.entityIDs.slice();
  const stops = [];
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  const realStop = port.stop;
  t.mock.method(port, "stop", (entity, ...rest) => { if (ids.includes(entity?.itemID)) stops.push(f.clock.now); return realStop.call(port, entity, ...rest); });
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  npc.noteNpcIncomingAggression(f.scene.getEntityByID(ids[0]), f.prey, f.clock.now);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "leave", "2 Merlins vs a Muninn leave");
  assert.ok(f.runtime.fighterEscape.active(f.guard.flightID), "the fighter escape plan is on");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const phases = new Set();
  let now = f.clock.now;
  for (let i = 0; i < 60 && f.guard.materialized; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now);
    f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, now);
    const live = f.guard.entityIDs.filter(id => f.scene.getEntityByID(id));
    for (const id of live) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, live, now);
    phases.add(f.guard.phase);
    if (/warping/.test(f.guard.phase)) break;
  }
  assert.ok(lines.some(l => /\[LivingPilot\].*reason=(dock|warp)\b/.test(l)), "escape reason logged: dock or warp");
  assert.deepEqual(stops, [], "no behaviour-loop stop on the leaving hulls");
  for (const id of f.guard.entityIDs) {
    const h = f.scene.getEntityByID(id);
    if (h) assert.ok(Number(h.flightEscapeUntilMs) > f.clock.now, `leaving hull ${id} carries the lease`);
  }
  // The warp itself: the next test.
  t.diagnostic(`phases ${[...phases].join(",")}`);
});

test("a leaving fighter wing warps off the grid (fighterEscape no longer re-plans its warp every pass while aligning)", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  const ids = f.guard.entityIDs.slice();
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  npc.noteNpcIncomingAggression(f.scene.getEntityByID(ids[0]), f.prey, f.clock.now);
  const phases = new Set();
  let now = f.clock.now;
  for (let i = 0; i < 60 && f.guard.materialized; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now);
    f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, now);
    phases.add(f.guard.phase);
    if (/warping/.test(f.guard.phase)) break;
  }
  assert.ok(!f.guard.materialized || [...phases].some(p => /warping/.test(p)), `it warped off (phases ${[...phases].join(",")})`);
});

test("a worker hull shot while still under a work order (a mining fleet's orbit of its rock): the lease keeps the order from flying it, it aligns and warps (E7 shape)", { skip }, t => {
  const { f, npc, ids, hull } = stagedHauler(t);
  const lines = capture(t);
  const controller = npc.getControllerByEntityID(ids[0]);
  const ordered = [];
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  for (const method of ["orbit", "followBall", "gotoPoint", "stop"]) {
    const real = port[method];
    t.mock.method(port, method, (entity, ...rest) => {
      if (ids.includes(entity?.itemID) && Number(entity.flightEscapeUntilMs) > f.clock.now) ordered.push(method);
      return real.call(port, entity, ...rest);
    });
  }
  // The stale work order a mining fleet leaves on its hulls (miningNpcOperations buildMiningMovementOrder).
  controller.manualOrder = { type: "orbit", targetID: f.prey.itemID, movementMode: "orbit", orbitDistanceMeters: 2_000 };
  let now = f.NOW + 10_000;
  f.clock.now = now;
  npc.noteNpcIncomingAggression(hull, f.prey, now);
  const phases = [], modes = [];
  for (let i = 0; i < 30; i++) {
    now += 1000;
    second(f, ids, now);
    phases.push(f.client.phase);
    modes.push(f.scene.getEntityByID(ids[0])?.mode || "gone");
    if (!f.client.materialized || /warping/.test(f.client.phase)) break;
  }
  assert.ok(Number(f.scene.getEntityByID(ids[0])?.flightEscapeUntilMs || 0) > 0 || !f.client.materialized, "the escape leased the hull");
  assert.ok(lines.some(l => l.includes("[LivingFlee]") && /decision=warp-(station|celestial)/.test(l)), "the escape decided a warp");
  // (One think may carry the order out in the scene tick before the escape's first pass; from the lease on, none.)
  assert.deepEqual(ordered, [], `no behaviour-loop movement from the stale order while leased (modes ${modes.join(",")})`);
  assert.ok(!f.client.materialized || phases.some(p => /warping/.test(p)) || modes.includes("WARP"),
    `it warped within 30 s (phases ${[...new Set(phases)].join(",")})`);
});

// Unit controls on the behaviour loop's movement path (no world data needed).
function movementCalls(hull, nowMs, directive) {
  const calls = [];
  // The movement-queue questions (EveJS 261028.1) are reads, not orders: nothing is queued here.
  const scene = new Proxy({ systemID: 30001045, getCurrentSimTimeMs: () => nowMs, getEntityByID: () => null,
    hasQueuedWarpOrder: () => false, hasQueuedMovementChange: () => false }, {
    get: (target, key) => key in target ? target[key] : (...args) => { calls.push(String(key)); return { success: true }; } });
  const threat = { itemID: 2, kind: "ship", position: { x: 9_000, y: 0, z: 0 } };
  require("../src/space/npc/npcBehaviorLoop").__testing.syncNpcMovement(scene, hull, threat, directive);
  return calls;
}
const NOW_MS = 1_800_000_000_000;
const hullOf = extra => ({ itemID: 1, kind: "ship", mode: "STOP", position: { x: 0, y: 0, z: 0 }, ...extra });

const LEASED = NOW_MS + 3_000;

test("the behaviour loop gives an escaping worker hull (lease on) no movement: no stop, no run, no orbit, no follow", () => {
  const hauler = hullOf({ npcRole: "hauler", livingUniverseFlightID: "f", flightEscapeUntilMs: LEASED, mode: "GOTO", speedFraction: 1 });
  for (const movementMode of ["stop", "flee", "orbit", "follow"]) {
    assert.deepEqual(movementCalls(hauler, NOW_MS, { movementMode, orbitDistanceMeters: 5_000 }), [], movementMode);
  }
});

test("every worker role of an escaping flight gets no behaviour-loop movement while leased (market operator, manufacturer, ice miner)", () => {
  for (const npcRole of ["market_operator", "manufacturer", "ice_miner"]) {
    const hull = hullOf({ npcRole, livingUniverseFlightID: "f", flightEscapeUntilMs: LEASED, mode: "GOTO", speedFraction: 1 });
    for (const movementMode of ["stop", "flee", "orbit", "follow"]) {
      assert.deepEqual(movementCalls(hull, NOW_MS, { movementMode, orbitDistanceMeters: 5_000 }), [], `${npcRole} ${movementMode}`);
    }
  }
});

test("CPL controls: a woken market operator, manufacturer or ice miner never turns its guns on the attacker; police still do", () => {
  const policy = require("../src/space/npc/npcEngagementPolicy");
  for (const npcRole of ["market_operator", "manufacturer", "ice_miner", "hauler"]) {
    const hull = hullOf({ npcRole, livingUniverseFlightID: "f" });
    assert.equal(policy.getPromotionOverrides(hull).autoActivateWeapons, false, `${npcRole}: no return fire`);
    assert.equal(policy.fleesByFlight(hull), true, `${npcRole}: flees by its flight`);
  }
  const police = hullOf({ npcRole: "police", livingUniverseFlightID: "p" });
  assert.notEqual(policy.getPromotionOverrides(police).autoActivateWeapons, false, "police keep their guns");
  assert.equal(policy.fleesByFlight(police), false, "police fight");
});

test("controls: a miner on its rock with no lease, an expired lease, and a fighter without combatEscape still move", () => {
  const miner = hullOf({ npcRole: "miner", livingUniverseFlightID: "m" });
  assert.ok(movementCalls(miner, NOW_MS, { movementMode: "flee" }).includes("gotoPoint"), "a miner with no lease moves (mining orders)");
  const expired = hullOf({ npcRole: "hauler", livingUniverseFlightID: "f", flightEscapeUntilMs: NOW_MS - 1 });
  assert.ok(movementCalls(expired, NOW_MS, { movementMode: "flee" }).includes("gotoPoint"), "lease over: moves");
  const fighting = hullOf({ npcRole: "police", livingUniverseFlightID: "p", flightEscapeUntilMs: LEASED });
  assert.ok(movementCalls(fighting, NOW_MS, { movementMode: "flee" }).includes("gotoPoint"), "a fighter without combatEscape moves, lease or not");
});

test("a leaving fighter (combatEscape + lease) gets no behaviour-loop movement", () => {
  const leaving = hullOf({ npcRole: "police", livingUniverseFlightID: "p", combatEscape: true, flightEscapeUntilMs: LEASED, mode: "GOTO", speedFraction: 1 });
  assert.deepEqual(movementCalls(leaving, NOW_MS, { movementMode: "stop" }), [], "not stopped");
  assert.deepEqual(movementCalls(leaving, NOW_MS, { movementMode: "flee" }), [], "no ship-level run");
});
